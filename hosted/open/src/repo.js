// One desk's Git repository, without a working tree: every save is one commit, written straight into the object's database and then pushed.
import { Buffer } from "node:buffer";
import { deflateSync, inflateSync } from "node:zlib";
import git from "isomorphic-git";
import web from "isomorphic-git/http/web";
import { sqlFiles } from "./files.js";
import { EACH, objectsIn, sha1, TOO_MUCH } from "./pack.js";
import { MIN_LOOSE, sharedTrees } from "./trees.js";
import { joined } from "./zip.js";

const gitdir = "/git";
const objectPath = (oid) => `${gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
// Rebuilding a desk from its repository fits a Worker's memory up to here; at 74 MB it didn't (measured 2026-12-23). On GitHub a bigger one is held in part: the folders and the Markdown files as they are now, without its history and other files.
export const FULL = 50_000_000;
// Bytes of what a repository on GitHub unpacks to. Past this it is held in part too, however small it comes: many versions of one big file made 500 MB of 41, and Cloudflare stopped every try (measured 2026-12-26).
export const UNPACKED = 100_000_000;
const BRANCH = "main";
export const MAIN = `refs/heads/${BRANCH}`;
// Bytes. When more than this is new in a repository held in part, its newest folders come quicker than every commit since, which must be in well before an app gives up. About 1,150 commits, where both take as long (measured 2026-12-25): Desk doesn't say who made the ones it left out.
const NEWS = 700_000;
// Bytes. A pack with nothing in it is only its own name.
const EMPTY = 32;
// The folder with nothing in it, which Git doesn't always send.
const NOTHING = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// Names that would be another folder, or Git's own, on someone's computer, and what doesn't show in a name. The same ones as isomorphic-git refuses.
const UNSAFE = /[\\/]|^([. ]+|\.git[. ]*|\.?git~[1-9][. ]*)(:|$)/i;
const UNSEEN = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;
// Bytes of what was just downloaded that stay in memory for the next step. Reading them back from storage took longer than the download. One bigger than `MOST` isn't kept. A download is in memory too while it is taken apart, so with a big one less is kept: `BOTH` together.
const KEPT = 12_000_000;
const BOTH = 30_000_000;
const MOST = 1_000_000;
// Bytes of a download that are written before waiting for what was written earlier.
const LOT = 4_000_000;
// How many commits are read to find who changed what.
const FAR = 2000;
// Milliseconds in all that GitHub gets to send what is missing on the way there. Someone is waiting, and what isn't found by then only goes without a name.
const WAIT = 5000;
// The same for the folders that an undo brings back. A save can be waiting for these, and when they take longer the next try takes everything again.
const UNDO = 15_000;
// Files asked for by name at once.
export const BATCH = 400;
const text = new TextEncoder();
// A stalled request must fail, because everything else on the desk waits behind it.
const deadline = (seconds, signal) => {
  const timeout = AbortSignal.timeout(Math.ceil(seconds * 1000));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};
const within = (seconds, signal) => ({ request: (options) => web.request({ ...options, signal: deadline(seconds, signal) }) });
async function ask({ url, authorization, signal }, service, seconds, body) {
  const type = `application/x-git-${service}`;
  const response = await fetch(`${url}/git-${service}`, { method: "POST", signal: deadline(seconds, signal), body, headers: { authorization, "content-type": `${type}-request`, accept: `${type}-result`, "user-agent": "git/desk", ...(service === "upload-pack" && { "git-protocol": "version=2" }) } });
  if (!response.ok) throw new Error(`The repository answered ${response.status}`);
  return response.body;
}
// Git's messages come and go in lines that start with their own length.
const line = (words) => (words.length + 4).toString(16).padStart(4, "0") + words;
async function* lines(body, most = FULL) {
  let left = new Uint8Array();
  for await (const part of upTo(most, body)) {
    left = joined([left, part]);
    let at = 0;
    for (let size; left.length - at >= 4 && left.length - at >= (size = parseInt(plainText(left.subarray(at, at + 4)), 16)); at += Math.max(size, 4)) if (size > 4) yield left.slice(at + 4, at + size);
    left = left.slice(at);
  }
}
const plainText = (bytes) => new TextDecoder().decode(bytes);
// The objects `wants` and what they need, as one pack. After the commit `from`, only what is new since comes. `part` leaves out what is in files, and the history before that. `alone` leaves out what they need.
async function packOf(remote, wants, { from, part, alone, seconds = 120 } = {}) {
  const asked = ["no-progress", "ofs-delta", part && "filter blob:none", alone && "filter tree:0", (alone || (part && !from)) && "deepen 1", ...wants.map((oid) => `want ${oid}`), from && `have ${from}`, "done"];
  const pack = [];
  let began = false;
  let refused;
  for await (const one of lines(await ask(remote, "upload-pack", seconds, `${line("command=fetch")}${line("object-format=sha1")}0001${asked.filter(Boolean).map(line).join("")}0000`), part && from ? NEWS : FULL)) {
    if (!began) began = (refused = plainText(one)).startsWith("packfile");
    else if (one[0] === 1) pack.push(one.subarray(1));
    else if (one[0] === 3) throw new Error(plainText(one.subarray(1)));
  }
  if (!began) throw new Error(refused ?? "The repository sent nothing");
  return joined(pack);
}
async function* upTo(most, body) {
  let size = 0;
  for await (const part of body) {
    if ((size += part.byteLength) > most) throw new Error("That repository is too big to be a desk");
    yield part;
  }
}
// Whoever saved is the commit's author, by the name others here know them by. Their address stays out of it.
const plain = (name) => name?.replace(/[\p{C}<>]+/gu, " ").trim().slice(0, 40).trim();
const authorOf = (name, at) => `${plain(name) || "Desk"} <desk@users.noreply.ouro.bot> ${Math.floor(at / 1000)} +0000`;

function checkName(path) {
  if (!path || path.includes("\0") || UNSAFE.test(path.replace(UNSEEN, ""))) throw new Error(`A name in that repository isn't safe on every computer: ${path}`);
}

// Git orders names by their UTF-8 bytes, as though a folder's name ends in a slash.
function treeOf(entries) {
  const sorted = entries.map(({ mode, path, oid }) => ({ mode, path, oid, name: Buffer.from(mode === "040000" ? `${path}/` : path) }));
  sorted.sort((a, b) => Buffer.compare(a.name, b.name));
  const parts = [];
  for (const { mode, path, oid } of sorted) {
    parts.push(text.encode(`${mode === "040000" ? "40000" : mode} ${path}\0`), Buffer.from(oid, "hex"));
  }
  return joined(parts);
}

/** `away` gives where the rest is of a repository held in part, or null. With `folders` a whole desk can also ask for a lost folder. */
export function openRepo(storage, away = async () => null) {
  const { sql } = storage;
  const trees = sharedTrees(sql);
  const files = sqlFiles(storage, trees.loose);
  // What the last download brought, by path, and how much more fits.
  const fresh = new Map();
  let room = KEPT;
  // Saves in one turn usually ask about the same acknowledged revision. Appending
  // to the checked tip preserves its ancestry; taking another history does not.
  let checked;
  const at = { fs: { ...files, promises: { ...files.promises, readFile: async (path, options) => fresh.get(path) ?? files.promises.readFile(path, options) } }, gitdir };
  // Keep the pieces and the listing in one transaction, including on a Git retry.
  const share = (path, split, loose) => storage.transactionSync(() => {
    const ids = split();
    if (ids || loose) files.put(path, ids ?? loose);
    return Boolean(ids);
  });
  const treeFs = { promises: { ...at.fs.promises, async writeFile(path, data) { share(path, () => trees.compact(path, data), data); } } };
  // Given the short name, isomorphic-git writes a commit to `main` beside the branch and reads that first, so every call uses the full one. Desks from before 2026-12-24 have theirs moved here.
  sql.exec("UPDATE OR REPLACE files SET path = ?, folder = ? WHERE path = ?", `${gitdir}/${MAIN}`, `${gitdir}/refs/heads`, `${gitdir}/${BRANCH}`);
  // What a download that was stopped left behind, before 2026-12-26.
  sql.exec("DELETE FROM files WHERE path > '/new/' AND path < '/new0'");
  const missing = (error) => { if (error.code === "NotFoundError") return null; throw error; };
  const last = () => git.resolveRef({ ...at, ref: MAIN }).catch(missing);
  const commitAt = async (oid) => (await git.readCommit({ ...at, oid })).commit;
  // Use the same native compression as for a download. A separate compression
  // stream for each object made a save yield between each of its writes.
  const write = (type, object) => {
    const oid = sha1(`${type} ${object.byteLength}\0`, object);
    return git.writeObject({ ...at, fs: type === "tree" ? treeFs : at.fs, type, oid, format: "deflated", object: loose(type, object) });
  };
  const keep = async (oid, type, object, packed) => {
    const path = objectPath(oid);
    if (type === "tree" && share(path, () => trees.split(object))) return path;
    const data = loose(type, object, packed);
    await at.fs.promises.writeFile(path, data);
    if (data.byteLength < MOST && (room -= data.byteLength + EACH) > 0) fresh.set(path, data);
    return path;
  };
  // A repository held in part has none of the history before it began, but GitHub takes it to have that. So what an undo brings back isn't sent, nor is the commit that an older branch began at. These are asked for by name, when they are needed.
  let left = Infinity;
  // What else to ask for the first time that something is missing.
  let more = null;
  const bring = async (oids, options) => {
    if (!oids.length) return;
    const began = Date.now();
    const time = () => left - (Date.now() - began);
    let timer;
    const late = new Promise((_, reject) => { if (left < Infinity) timer = setTimeout(reject, Math.max(left, 0), new DOMException("GitHub took too long to send what is missing", "TimeoutError")); });
    late.catch(() => {});
    try {
      const remote = await Promise.race([away(options), late]);
      while (remote && oids.length) {
        if (time() <= 0) await late;
        const some = oids.splice(0, BATCH);
        const pack = await packOf(remote, some, { alone: true, seconds: Math.min(20, Math.max(time(), 1) / 1000) }).catch((error) => {
          // A missing piece can affect a folder on GitHub and a newer one only
          // here. Restore the former first: that can repair both.
          const lost = /not our ref (\w+)/.exec(error.message)?.[1];
          if (!options?.folders || some.length === 1 || !some.includes(lost)) throw error;
          oids.unshift(...some.filter((oid) => oid !== lost));
        });
        if (pack) await unpack(pack, keep);
      }
    } finally {
      clearTimeout(timer);
      left = time();
    }
  };
  // Does `work`, for which GitHub gets `ms` in all to send what is missing.
  async function inTime(ms, work) {
    left = ms;
    try {
      return await work();
    } finally {
      left = Infinity;
    }
  }
  // What is in the folder `oid`. isomorphic-git takes twice as long, and a search can open thousands (measured 2026-12-25).
  async function folder(oid) {
    if (oid === NOTHING) return [];
    const data = await at.fs.promises.readFile(objectPath(oid), { raw: true }).catch((error) => { throw Object.assign(error, { code: "NotFoundError" }); });
    const bytes = typeof data === "string" ? trees.open(data) : inflateSync(data);
    if (sha1(bytes) !== oid || bytes.toString("latin1", 0, 5) !== "tree ") throw new Error(`The folder ${oid} is damaged`);
    const found = [];
    for (let start = bytes.indexOf(0) + 1; start < bytes.byteLength; ) {
      const space = bytes.indexOf(32, start);
      const end = bytes.indexOf(0, space);
      const mode = bytes.toString("latin1", start, space).padStart(6, "0");
      const path = bytes.toString("utf8", space + 1, end);
      checkName(path);
      found.push({ mode, path, oid: bytes.toString("hex", end + 1, start = end + 21), type: { "040000": "tree", 160000: "commit" }[mode] ?? "blob" });
    }
    return found;
  }
  // What is in each of the folders `trees`, by its name. `known` has some of them already.
  async function lists(trees, known = new Map()) {
    const found = new Map([[null, []]]);
    for (const oid of trees) if (!found.has(oid)) found.set(oid, known.get(oid) ?? (await folder(oid).catch(missing)));
    const gone = [...found.keys()].filter((oid) => !found.get(oid));
    if (gone.length) {
      const all = more;
      more = null;
      if (all) await all();
      const still = [];
      for (const oid of gone) if (!(await folder(oid).catch(missing))) still.push(oid);
      await bring(still, { folders: true });
    }
    for (const oid of gone) found.set(oid, await folder(oid));
    return found;
  }
  // Brings those of `trees` that aren't here, together.
  async function here(trees) {
    const gone = [];
    for (const oid of new Set(trees)) if (oid && !(await folder(oid).catch(missing))) gone.push(oid);
    await bring(gone, { folders: true });
  }
  // Brings what `walk` would open for every one of `pairs` of trees, all of one level together. Only one pair is in memory at a time.
  async function complete(pairs) {
    const inside = (one) => (one?.type === "tree" ? one.oid : null);
    for (let level = pairs; level.length; ) {
      await here(level.flat());
      const next = new Map();
      for (const [a, b] of level) {
        const found = await lists([a, b]);
        const [before, after] = [a, b].map((oid) => new Map(found.get(oid).map((entry) => [entry.path, inside(entry)])));
        for (const [path, is] of after) if (is && before.get(path) !== is) next.set(`${before.get(path)} ${is}`, [before.get(path) ?? null, is]);
        for (const [path, was] of before) if (was && !after.get(path)) next.set(`${was} `, [was, null]);
      }
      level = [...next.values()];
    }
  }
  // The same for what `blobAt` would open. Each of `asked` is a tree and paths in it, every path a list of names.
  async function reach(asked) {
    for (let level = asked; level.length; ) {
      await here(level.map(([tree]) => tree));
      const next = [];
      for (const [tree, paths] of level) {
        const inside = new Map((await entries(tree)).filter(({ type }) => type === "tree").map(({ path, oid }) => [path, oid]));
        for (const [name, some] of Map.groupBy(paths.filter((path) => path.length > 1), ([name]) => name)) if (inside.has(name)) next.push([inside.get(name), some.map((path) => path.slice(1))]);
      }
      level = next;
    }
  }
  const entries = async (tree = null) => (await lists([tree])).get(tree);

  // A null entry.oid removes only an entry of the requested kind, never a folder in place of a note.
  async function edit(oid, [name, ...rest], entry) {
    checkName(name);
    const others = await entries(oid);
    const old = others.find((entry) => entry.path === name);
    const kept = others.filter((entry) => entry !== old);
    // On GitHub someone can have made a file where a folder goes, or the other way round. Theirs stays, under another name.
    const theirs = old && (old.type === "tree") !== (rest.length > 0 || entry.type === "tree") && old;
    if (theirs && !entry.oid) return oid;
    if (theirs) {
      let path = `${name}-${theirs.oid.slice(0, 12)}`;
      while (kept.some((entry) => entry.path === path)) path += "-2";
      kept.push({ ...theirs, path });
    }
    if (rest.length) {
      const next = await edit(theirs ? null : old?.oid, rest, entry);
      if (next) kept.push({ mode: "040000", path: name, oid: next, type: "tree" });
    } else if (entry.oid) kept.push({ ...entry, path: name });
    if (!kept.length) return null;
    // Leave normalization of non-standard modes from another writer to Git.
    if (kept.some(({ mode }) => !/^(040000|100644|100755|120000|160000)$/.test(mode))) return git.writeTree({ ...at, fs: treeFs, tree: kept });
    return write("tree", treeOf(kept));
  }

  // Every commit in the history of `oid` that is here and isn't in `seen`, which grows. Every parent, because someone who pulls before they push can have ours as the second.
  async function* history(oid, seen = new Set()) {
    const next = [oid];
    for (const one of next) {
      if (!one || seen.has(one)) continue;
      seen.add(one);
      const found = await commitAt(one).catch(missing);
      if (!found) continue;
      yield [one, found];
      next.push(...found.parent);
    }
  }
  // Whether `commit` is in the history of `oid`. That it can be read isn't enough: a download that was stopped leaves commits the desk doesn't have yet.
  async function reaches(oid, commit) {
    if (await commitAt(commit).catch(missing)) for await (const [one] of history(oid)) if (one === commit) return true;
    return false;
  }

  // Calls `each(path, before, after)` for every file and folder that isn't the same in two trees. Folders that are the same aren't opened.
  // `known` keeps what is read of `was` for a walk that has it as `is`, as the next older commit does.
  async function walk(was, is, each, known = new Map()) {
    const inside = (one) => (one?.type === "tree" ? one.oid : null);
    // A level at a time, so that what isn't here is asked for together.
    for (let level = [["", was ?? null, is ?? null]]; level.length; ) {
      const pairs = level.filter(([, a, b]) => a !== b);
      const found = await lists(pairs.flatMap(([, a, b]) => [a, b]), known);
      level = [];
      for (const [folder, a, b] of pairs) {
        known.delete(b);
        if (a) known.set(a, found.get(a));
        const [before, after] = [a, b].map((oid) => new Map(found.get(oid).map((entry) => [entry.path, entry])));
        for (const path of new Set([...before.keys(), ...after.keys()])) {
          const [old, now] = [before.get(path), after.get(path)];
          if (old?.oid === now?.oid) continue;
          each(folder + path, old, now);
          level.push([`${folder}${path}/`, inside(old), inside(now)]);
        }
      }
    }
  }
  async function markdown(was, is, known) {
    const found = new Map();
    const file = (one) => (one?.type === "blob" ? one.oid : null);
    await walk(was, is, (path, a, b) => { if (path.endsWith(".md") && file(a) !== file(b)) found.set(path, [file(a), file(b)]); }, known);
    return found;
  }

  // The Markdown files that aren't the same in two commits, as a map of path to its blob in each. Null is a commit with nothing in it.
  const differ = async (was, is) => markdown(...(await Promise.all([was, is].map(async (one) => one && (await commitAt(one)).tree))));

  // Calls `each(oid, type, object, packed)` for every object in `pack`, which may be `limit` bytes together, and `big` once, before that comes to more than we hold.
  async function unpack(pack, each, limit, big) {
    room = Math.min(room, BOTH - pack.byteLength);
    let size = 0;
    let before;
    // Two versions of a file of 45 MB fit in memory, and three don't. So the loop below never holds what is in one, which would stay until the next is made (measured 2026-12-26).
    const taken = async (one) => {
      const [, , { byteLength }] = one;
      await each(...one);
      one.length = 0;
      return byteLength + EACH;
    };
    for (const one of objectsIn(pack, KEPT / 2, limit, big ? FULL : Infinity)) {
      if (!one) await big();
      if (!one || (size += await taken(one)) < LOT) continue;
      size = 0;
      // Cloudflare stops a desk whose writes have waited for half a minute, which taking 45 MB of notes apart in one go did. So no more than two lots wait at once.
      await new Promise((next) => setTimeout(next));
      await before;
      before = storage.sync();
    }
    // And none are left when it ends: an alarm that was set while a lot still waited had Cloudflare stop the desk every time (measured 2026-12-26).
    await before;
    await storage.sync();
  }

  async function entryAt(tree, path) {
    let one = { type: "tree", oid: tree };
    for (const name of path.split("/")) one = one?.type === "tree" && (await entries(one.oid)).find((entry) => entry.path === name);
    return one;
  }
  async function blobAt(tree, path) {
    const one = await entryAt(tree, path);
    return one?.type === "blob" ? one.oid : null;
  }

  // The commits in the history of `to` that aren't in that of `until`. The newest is read first on both sides, so nothing much older than where they part is read. Wrong clocks can only make it a few too many.
  async function since(to, until) {
    const old = new Map();
    const news = new Map();
    let next = [];
    const see = async (oid, was) => {
      if (!oid || old.get(oid) || old.get(oid) === was) return;
      old.set(oid, was);
      const commit = await commitAt(oid).catch(missing);
      if (commit) next.push([oid, commit]);
    };
    await see(until, true);
    await see(to, false);
    while (old.size <= FAR && next.some(([oid]) => !old.get(oid))) {
      const newest = next.reduce((a, b) => (b[1].committer.timestamp > a[1].committer.timestamp ? b : a));
      next = next.filter((one) => one !== newest);
      const [oid, commit] = newest;
      if (old.get(oid)) news.delete(oid);
      else news.set(oid, commit);
      for (const parent of commit.parent) await see(parent, old.get(oid));
    }
    // One from a clock that was far behind hasn't had its turn.
    for (const [oid, commit] of next) if (!old.get(oid)) news.set(oid, commit);
    return news;
  }

  const refs = async ({ url, authorization, signal }) => {
    const all = await git.listServerRefs({ http: within(20, signal), url, protocolVersion: 1, headers: { authorization } });
    return new Map(all.filter(({ ref }) => ref.startsWith("refs/")).map(({ ref, oid }) => [ref, oid]));
  };

  async function revision(parent, tree, message, by) {
    const body = message.replaceAll("\r", "").replace(/^\n+|\n+$/g, "");
    const when = by?.at || Date.now();
    const header = `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author ${authorOf(by?.name, when)}\ncommitter ${authorOf(null, when)}\n`;
    return write("commit", text.encode(`${header}\n${body}\n`));
  }

  return {
    head: last,
    /** Make room on desks whose old folder listings are still loose. Each replacement stands alone. */
    async compact() {
      let size = 0;
      for (const { path } of sql.exec("SELECT path FROM files WHERE path LIKE '/git/objects/%' AND typeof(data) = 'blob' GROUP BY path HAVING sum(length(data)) BETWEEN ? AND ?", MIN_LOOSE, MOST).toArray()) {
        const data = files.read(path);
        if (!share(path, () => trees.compact(path, data, true))) continue;
        if ((size += data.byteLength) >= LOT) {
          await storage.sync();
          size = 0;
        }
      }
    },
    /** The repository as a folder Git can clone, up to `commit`: each file's path, and a function that reads it. */
    folder(commit) {
      const objects = sql.exec("SELECT path FROM files WHERE part = 0 AND data IS NOT NULL AND path LIKE ? ORDER BY path", `${gitdir}/objects/%`).toArray();
      const read = (path) => {
        try {
          return files.read(path);
        } catch (error) {
          if (error.code === "ENOENT") throw new Error("The repository changed while it was being copied");
          throw error;
        }
      };
      return [
        ["HEAD", () => `ref: ${MAIN}\n`],
        ["config", () => "[core]\n\trepositoryformatversion = 0\n\tbare = true\n"],
        [MAIN, () => `${commit}\n`],
        ...objects.map(({ path }) => [path.slice(gitdir.length + 1), () => read(path)]),
      ];
    },
    /** Whether `commit` is in this desk's history, or the history of `tip`. */
    async has(commit, tip) {
      if (tip != null) return reaches(tip, commit);
      const head = await last();
      if (checked && checked.head === head && checked.commit === commit) return true;
      if (!(await reaches(head, commit))) return false;
      checked = { head, commit };
      return true;
    },
    /** The newest of `ours` and the commits before it that `theirs` has too, or null when they never met. */
    async shared(ours, theirs) {
      const seen = new Set();
      for await (const _ of history(theirs, seen));
      for (let oid = ours; oid; oid = (await commitAt(oid)).parent[0]) if (seen.has(oid)) return oid;
      return null;
    },
    /** Every commit in this desk's history after `until`, as far as it is here. */
    async all(until) {
      const seen = new Set(until && [until]);
      for await (const _ of history(await last(), seen));
      return seen;
    },
    /** Where the waiting commits began, if the repository has no branch to tell us. */
    async before(waiting) {
      let oid = await last();
      while (oid && waiting.has(oid)) oid = (await commitAt(oid)).parent[0] ?? null;
      return oid;
    },
    /** The commits after `from`, oldest first, each with the Markdown files it changed as `differ` gives them. `initial` includes the first save on an empty branch. Without a known starting point, `all` of what differs is given as one. */
    async after(from, initial = false) {
      const to = await last();
      const found = [];
      for (let oid = to; oid !== from; oid = found[0].parent[0] ?? null) {
        const commit = (from || initial) && oid && (await commitAt(oid).catch(missing));
        if (!commit) return to ? [{ oid: to, name: null, at: Date.now(), message: "Keep notes the repository didn't have", files: await differ(from, to), all: true }] : [];
        found.unshift({ oid, ...commit });
      }
      const news = [];
      for (const { oid, author, message, tree, parent } of found) news.push({ oid, name: author.name === "Desk" ? null : plain(author.name), at: author.timestamp * 1000, message: message.trim(), files: await markdown(parent.length ? (await commitAt(parent[0])).tree : null, tree) });
      return news;
    },
    init: () => git.init({ ...at, bare: true, defaultBranch: BRANCH }),

    // Commits `files`, each `{path, content}` with null content to remove it, and returns the commit.
    async commit(files, message, by) {
      const parent = await last();
      let tree = parent && (await commitAt(parent)).tree;
      for (const { path, content } of files) tree = await edit(tree, path.split("/"), { mode: "100644", oid: content === null ? null : await write("blob", text.encode(content)), type: "blob" });
      tree ??= await write("tree", new Uint8Array());
      const head = await revision(parent, tree, message, by);
      await git.writeRef({ ...at, ref: MAIN, value: head, force: true });
      if (checked && checked.head === parent) checked.head = head;
      return head;
    },

    /** Includes folders and modes: a destination occupied by even one unindexed file isn't free. */
    async entries(head) {
      const found = new Map();
      await walk(null, (await commitAt(head)).tree, (path, _, entry) => found.set(path, entry));
      return found;
    },

    /** An edit can follow a lost reply; a task which left and was replaced isn't the one we moved. */
    async stayed(path, since) {
      const seen = new Set();
      const next = [await last()];
      for (const oid of next) {
        if (oid === since) return true;
        if (seen.has(oid)) continue;
        seen.add(oid);
        const commit = await commitAt(oid).catch(missing);
        if (commit && await blobAt(commit.tree, path)) next.push(...commit.parent);
      }
      return false;
    },

    /** Keep the exact rename visible to git log --follow even for a one-line log whose only link changes.
     * Both revisions go in one guarded ref update. Neither enters the per-note replay queue. */
    async move(parent, from, to, edits, by) {
      let tree = (await commitAt(parent)).tree;
      const source = await entryAt(tree, from);
      if (source?.type !== "tree" || (await entryAt(tree, to))) throw new Error("The folder cannot move there");
      tree = await edit(tree, from.split("/"), { type: "tree", oid: null });
      tree = await edit(tree, to.split("/"), source);
      let head = await revision(parent, tree, `Move ${from} to ${to}`, by);
      for (const { path, content } of edits) {
        const next = path.startsWith(`${from}/`) ? to + path.slice(from.length) : path;
        const old = await entryAt(tree, next);
        if (!/^(100644|100755|120000)$/.test(old?.mode)) throw new Error("Only files and links can be rewritten");
        tree = await edit(tree, next.split("/"), { ...old, oid: await write("blob", text.encode(content)) });
      }
      if (edits.length) head = await revision(head, tree, `Update the card and links for ${to}`, by);
      return { head, take: () => at.fs.writeText(`${gitdir}/${MAIN}`, `${head}\n`) };
    },

    /** Calls `each(path, name, at)` once for every Markdown file changed after the commit `until`, as far as it can find out in time: who made its last change, and when, as `git log` says. A merge only changed what is in none of the commits it joins. A very long history is read only so far back, and one held in part as far as it is here. */
    async changes(until, each) {
      try {
        await inTime(WAIT, () => this.names(until, each));
      } catch (error) {
        // The notes are here, and only some of the names aren't.
        console.error(error);
      } finally {
        more = null;
      }
    },
    /** As `changes`, but fails when what it needs doesn't come. */
    async names(until, each) {
      const head = await last();
      const news = await since(head, until);
      // Without the commit it was at before, a desk held in part begins here, and what came before isn't asked for.
      const began = until && (await commitAt(until).catch(missing));
      const parentOf = (oid) => commitAt(oid).catch(missing);
      if (began) {
        const older = [];
        for (const oid of new Set([...news.values()].flatMap(({ parent }) => parent))) if (!news.has(oid) && !(await parentOf(oid))) older.push(oid);
        await bring(older);
        more = async () => {
          const pairs = [];
          for (const { tree, parent } of news.values()) if (parent.length) pairs.push([(await parentOf(parent[0]))?.tree ?? null, tree]);
          await complete(pairs);
          const others = [];
          for (const { tree, parent: [first, ...rest] } of news.values()) if (rest.length) {
            const paths = [...(await markdown((await parentOf(first))?.tree, tree)).keys()].map((path) => path.split("/"));
            for (const one of rest) others.push([(await parentOf(one))?.tree, paths]);
          }
          await reach(others.filter(([tree, paths]) => tree && paths.length));
        };
      }
      const known = new Map();
      const waits = new Map();
      for (const { parent } of news.values()) for (const one of parent) waits.set(one, (waits.get(one) ?? 0) + 1);
      // Which files each commit is still asked about: only `paths`, or with `all`, every one but those.
      const asked = new Map([[head, { all: true, paths: new Set() }]]);
      const ask = (oid, all, paths) => {
        const had = asked.get(oid);
        if (!had) return asked.set(oid, { all, paths });
        if (all && had.all) return asked.set(oid, { all, paths: paths.intersection(had.paths) });
        if (!all && !had.all) return asked.set(oid, { all, paths: paths.union(had.paths) });
        asked.set(oid, { all: true, paths: all ? paths.difference(had.paths) : had.paths.difference(paths) });
      };
      for (const next = [head]; next.length; ) {
        const oid = next.shift();
        const commit = news.get(oid);
        if (!commit) continue;
        const { all, paths } = asked.get(oid);
        const { author, tree, parent: [first, ...others] } = commit;
        const before = (all || paths.size) && first && (await parentOf(first));
        if (before || (!first && (all || paths.size))) {
          const changed = await markdown(before?.tree, tree, known);
          const rest = new Set([...changed.keys()].filter((path) => all !== paths.has(path)));
          if (first) ask(first, all, all ? paths.union(rest) : paths.difference(rest));
          for (const other of others) {
            if (!rest.size) break;
            const theirs = await parentOf(other);
            // It can be from there, and then it isn't this one's.
            if (!theirs) rest.clear();
            const same = new Set();
            if (theirs) for (const path of rest) if ((await blobAt(theirs.tree, path)) === changed.get(path)[1]) same.add(path);
            ask(other, false, same);
            for (const path of same) rest.delete(path);
          }
          for (const path of rest) each(path, plain(author.name), author.timestamp * 1000);
        }
        for (const one of commit.parent) {
          waits.set(one, waits.get(one) - 1);
          if (!waits.get(one)) next.push(one);
          if (!asked.has(one)) ask(one, false, new Set());
        }
      }
    },
    /** Lets go of what the last download left in memory. */
    rest() {
      fresh.clear();
      room = KEPT;
      checked = null;
    },

    // Sends every commit after `from`, the last one `remote` is known to have, and fails when it has another by now. A long history goes `batch` commits at a time, because each push is built in memory.
    async push(remote, { from = null, batch = 20, refill, candidate, known } = {}) {
      const to = candidate ?? await last();
      const refused = (why) => Object.assign(new Error(why), { code: "GitPushError" });
      // An earlier try can have landed some of it.
      let there = from ?? (await refs(remote)).get(MAIN);
      // Resume a refill only up to its previously acknowledged tip. A newer save can have landed without an answer and must be reconciled with search.
      if (there && !from && !(await reaches(refill === undefined ? to : refill, there))) throw refused("The repository has something else");
      const sent = new Set();
      if (from) sent.add(from);
      else for await (const _ of history(there, sent));
      const waiting = [];
      for (let oid = to; oid && !sent.has(oid); oid = (await commitAt(oid)).parent[0]) waiting.unshift(oid);
      while (waiting.length) {
        const next = waiting.splice(0, batch).at(-1);
        const objects = new Set();
        const other = new Set();
        for await (const [oid, { tree, parent: [parent] }] of history(next, sent)) {
          objects.add(oid).add(tree);
          await walk(parent && (await commitAt(parent)).tree, tree, (path, _was, is) => {
            // A moved folder can contain large attachments that only the repository has.
            if (known?.has(is?.oid)) return;
            if (is && is.type !== "commit") objects.add(is.oid);
            if (is?.type === "blob" && !path.endsWith(".md")) other.add(is.oid);
          });
        }
        // A desk held in part may move a file it never downloaded out of the way of a folder. A missing note, though, must fail packing so the desk can recover it.
        if (other.size && await away()) for (const oid of other) if (!(await git.readObject({ ...at, oid, format: "deflated" }).catch(missing))) objects.delete(oid);
        const { packfile } = await git.packObjects({ ...at, oids: [...objects] });
        const answer = [];
        for await (const one of lines(await ask(remote, "receive-pack", 20, joined([text.encode(`${line(`${there ?? "0".repeat(40)} ${next} ${MAIN}\0report-status`)}0000`), packfile])))) answer.push(plainText(one).trim());
        if (!answer.includes(`ok ${MAIN}`)) throw refused(answer.join("; "));
        there = next;
      }
      return to;
    },

    /** Which of our commits `oids` are in the history of `remote`'s commit `there`, when that history isn't here. It then has nothing to send for one. That it knows one isn't enough: a push it refused can leave one behind. */
    async landed(remote, there, oids) {
      const news = await Promise.all(oids.map((oid) => packOf(remote, [oid], { from: there, part: true }).catch((error) => { if (!/not our ref/.test(error.message)) throw error; })));
      return oids.filter((_, i) => news[i]?.length <= EMPTY);
    },

    /** What `remote` has: each branch and tag, and its commit. */
    refs,

    differ,

    /** The Markdown files in `commit`, as a map of path to blob. */
    files: async (commit) => new Map([...(await differ(null, commit))].map(([path, [, oid]]) => [path, oid])),

    /** The blob at `path` in `commit`, or null. */
    find: async (commit, path) => commit && blobAt((await commitAt(commit)).tree, path),

    /** How many objects are here. */
    count: () => sql.exec("SELECT count(*) AS n FROM files WHERE part = 0 AND folder > ? AND folder < ?", `${gitdir}/objects/`, `${gitdir}/objects0`).one().n,

    /** What is in each of the files `oids`, in any order, as `[oid, text]`, up to `most` bytes of it. The ones that can't be read here come from what `remote` answers, or fail without it, and stay here when `keeps` says so. One that isn't there either has null for its text. */
    async *read(oids, remote = null, { most, keeps } = {}) {
      const away = [];
      for (const oid of new Set(oids)) {
        const found = await git.readBlob({ ...at, oid }).catch((error) => { if (!remote) throw error; });
        if (found) yield [oid, plainText(found.blob.subarray(0, most))];
        else away.push(oid);
      }
      while (away.length) {
        const some = new Set(away.splice(0, BATCH));
        let lost;
        const pack = await packOf(await remote(), [...some]).catch((error) => { if (!some.delete(lost = /not our ref (\w+)/.exec(error.message)?.[1])) throw error; });
        if (!pack) {
          away.push(...some);
          yield [lost, null];
          continue;
        }
        // One at a time, because all of them together can be more than fits in memory.
        for (const [oid, type, object, packed] of objectsIn(pack, KEPT / 2)) {
          if (keeps) await keep(oid, type, object, packed);
          some.delete(oid);
          yield [oid, plainText(object.subarray(0, most))];
        }
        for (const oid of some) yield [oid, null];
      }
    },

    /** Downloads all that `remote` has beside what is here. The desk doesn't change yet, because a download can fail halfway. Returns its last commit, or null when it has none, and `take`, which makes this repository
     * that one, at once, and whether it is `whole`: not only what is new. With `from`, a commit this repository has all of, only what is new comes. When `from` is no longer in its history all of it comes, so nothing they took out of that is kept here. `remote.part` says to leave its history and other files there, and so does unpacking to more than `remote.most`. The `part` it answers says which it was. `remote.big` is called before what came is more than we hold. */
    async restore(remote, from = null) {
      const there = (await refs(remote)).get(MAIN) ?? null;
      const objects = new Set();
      let { part, most } = remote;
      const download = async (from) => unpack(await packOf(remote, [there], { part, from }), async (...one) => {
        remote.signal?.throwIfAborted();
        objects.add(await keep(...one));
      }, part ? Infinity : most, remote.big);
      const all = async () => {
        objects.clear();
        this.rest();
        await download();
      };
      let whole = !(there && from);
      // A repository that can't send only a part is asked for all of it.
      if (!whole) {
        await download(from).catch((error) => { if (error === TOO_MUCH) part = whole = true; else if (error.name === "TimeoutError") throw error; });
        whole ||= !(await reaches(there, from));
      }
      if (there && whole) await all().catch((error) => {
        if (error !== TOO_MUCH) throw error;
        part = true;
        return all();
      });
      // The folders that an undo brings back, before anything changes: without them the desk couldn't open.
      else if (there && part) await inTime(UNDO, () => differ(from, there));
      return {
        head: there,
        whole,
        part,
        take(emptyBase, pending = []) {
          checked = null;
          if (emptyBase !== undefined || !there) {
            if (emptyBase === null) sql.exec("DELETE FROM files WHERE path = ?", `${gitdir}/${MAIN}`);
            else if (emptyBase) at.fs.writeText(`${gitdir}/${MAIN}`, `${emptyBase}\n`);
            return;
          }
          for (const oid of pending) objects.add(objectPath(oid));
          if (whole) {
            for (const { path } of sql.exec("SELECT path FROM files WHERE part = 0 AND data IS NOT NULL AND path LIKE ?", `${gitdir}/objects/%`).toArray()) if (!objects.has(path)) sql.exec("DELETE FROM files WHERE path = ?", path);
            trees.prune();
          }
          at.fs.writeText(`${gitdir}/${MAIN}`, `${there}\n`);
        },
      };
    },
  };
}

// An object as Git keeps it in a file of its own. When it came compressed it stays so, because compressing a file of 45 MB again took more memory than there is: what goes before it is put into the same stream as a piece that isn't compressed, and the sum at the end made to cover both (RFC 1950 and 1951).
function loose(type, object, packed) {
  const before = text.encode(`${type} ${object.byteLength}\0`);
  if (!packed) return deflateSync(joined([before, object]));
  let [a, b] = [1, 0];
  for (const byte of before) b += a += byte;
  const sum = new DataView(new ArrayBuffer(4));
  const old = new DataView(packed.buffer, packed.byteOffset + packed.byteLength - 4, 4);
  sum.setUint16(0, (b + old.getUint16(0) + (a - 1) * object.byteLength) % 65_521);
  sum.setUint16(2, (a - 1 + old.getUint16(2)) % 65_521);
  return joined([packed.subarray(0, 2), Uint8Array.of(0, before.byteLength, 0, ~before.byteLength, 255), before, packed.subarray(2, -4), new Uint8Array(sum.buffer)]);
}
