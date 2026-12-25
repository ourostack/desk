// One desk's Git repository, without a working tree: every save is one commit, written straight into the object's database and then pushed.
import git from "isomorphic-git";
import web from "isomorphic-git/http/web";
import { sqlFiles } from "./files.js";
import { joined } from "./zip.js";

const gitdir = "/git";
// Where a pack is downloaded, away from the repository.
const ASIDE = "/new";
// Rebuilding a desk from its repository fits a Worker's memory up to here; at 74 MB it didn't (measured 2026-12-23).
export const FULL = 50_000_000;
const BRANCH = "main";
export const MAIN = `refs/heads/${BRANCH}`;
const text = new TextEncoder();
// A stalled request must fail, because everything else on the desk waits behind it.
const within = (seconds) => ({
  async request(options) {
    const response = await web.request({ ...options, signal: AbortSignal.timeout(seconds * 1000) });
    return { ...response, body: upToFull(response.body) };
  },
});
async function* upToFull(body) {
  let size = 0;
  for await (const part of body) {
    if ((size += part.byteLength) > FULL) throw new Error("That repository is too big to be a desk");
    yield part;
  }
}
// Whoever saved is the commit's author, by the name others here know them by. Their address stays out of it.
const plain = (name) => name?.replace(/[\p{C}<>]+/gu, " ").trim().slice(0, 40).trim();
const authorOf = ({ name, at } = {}) => ({ name: plain(name) || "Desk", email: "desk@users.noreply.ouro.bot", ...(at && { timestamp: Math.floor(at / 1000) }) });

export function openRepo(sql) {
  const at = { fs: sqlFiles(sql), gitdir };
  // Given the short name, isomorphic-git writes a commit to `main` beside the branch and reads that first, so every call uses the full one. Desks from before 2026-12-24 have theirs moved here.
  sql.exec("UPDATE OR REPLACE files SET path = ?, folder = ? WHERE path = ?", `${gitdir}/${MAIN}`, `${gitdir}/refs/heads`, `${gitdir}/${BRANCH}`);
  const clear = () => sql.exec("DELETE FROM files WHERE path = ? OR (path > ? AND path < ?)", ASIDE, `${ASIDE}/`, `${ASIDE}0`);
  // What a download that was stopped left behind.
  clear();
  const head = () => git.resolveRef({ ...at, ref: MAIN }).catch((error) => { if (error.code === "NotFoundError") return null; throw error; });
  const entries = async (tree) => (tree ? (await git.readTree({ ...at, oid: tree })).tree : []);

  // The tree `oid` with `bytes` at `path`, or without that file when `bytes` is null. Null when nothing is left in it.
  async function edit(oid, [name, ...rest], bytes) {
    const others = await entries(oid);
    const old = others.find((entry) => entry.path === name);
    const kept = others.filter((entry) => entry !== old);
    // On GitHub someone can have made a file where a folder goes, or the other way round. Theirs stays, under another name.
    const theirs = old && (old.type === "tree") !== rest.length > 0 && old;
    if (theirs && !bytes) return oid;
    if (theirs) {
      let path = `${name}-${theirs.oid.slice(0, 12)}`;
      while (kept.some((entry) => entry.path === path)) path += "-2";
      kept.push({ ...theirs, path });
    }
    const next = rest.length ? await edit(theirs ? null : old?.oid, rest, bytes) : bytes && (await git.writeBlob({ ...at, blob: bytes }));
    if (next) kept.push(rest.length ? { mode: "040000", path: name, oid: next, type: "tree" } : { mode: "100644", path: name, oid: next, type: "blob" });
    return kept.length ? git.writeTree({ ...at, tree: kept }) : null;
  }

  // Whether `commit` is in the history of `oid`. That it can be read isn't enough: a download that was stopped leaves commits the desk doesn't have yet.
  async function reaches(oid, commit) {
    const read = (one) => git.readCommit({ ...at, oid: one }).catch((error) => { if (error.code === "NotFoundError") return null; throw error; });
    if (!(await read(commit))) return false;
    // Every parent, because someone who pulls before they push can have ours as the second. The set grows while it is read.
    const seen = new Set([oid].filter(Boolean));
    for (const one of seen) {
      if (one === commit) return true;
      const found = await read(one);
      if (!found) return false;
      for (const parent of found.commit.parent) seen.add(parent);
    }
    return false;
  }

  // Fetches `main` into ASIDE and adds each object to this repository, noting its path in `objects`. After the commit `from`, only what is new since comes. Returns the last commit.
  async function download({ url, authorization }, objects, from) {
    const files = at.fs.promises;
    const aside = { fs: at.fs, gitdir: ASIDE, cache: {} };
    clear();
    await git.init({ ...aside, bare: true, defaultBranch: BRANCH });
    if (from) {
      const { object } = await git.readObject({ ...at, oid: from, format: "deflated" });
      await files.writeFile(`${ASIDE}/objects/${from.slice(0, 2)}/${from.slice(2)}`, object);
      await git.writeRef({ ...aside, ref: MAIN, value: from, force: true });
    }
    const { fetchHead } = await git.fetch({ ...aside, http: within(120), url, ref: MAIN, remoteRef: MAIN, singleBranch: true, tags: false, headers: { authorization } });
    const packs = `${ASIDE}/objects/pack`;
    for (const pack of fetchHead ? (await files.readdir(packs)).filter((name) => name.endsWith(".pack")) : []) {
      const { oids } = await git.indexPack({ ...aside, dir: packs, filepath: pack });
      for (const oid of oids) {
        const { type, object } = await git.readObject({ ...aside, oid, format: "content" });
        const path = `${gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
        await files.writeFile(path, await loose(type, object));
        objects.add(path);
      }
    }
    return fetchHead ?? null;
  }

  return {
    head,
    /** The repository as a folder Git can clone, up to `commit`: each file's path, and a function that reads it. */
    folder(commit) {
      const objects = sql.exec("SELECT path FROM files WHERE part = 0 AND data IS NOT NULL AND path LIKE ? ORDER BY path", `${gitdir}/objects/%`).toArray();
      const read = (path) => {
        const parts = sql.exec("SELECT data FROM files WHERE path = ? ORDER BY part", path).toArray();
        // Gone since it was listed, so the copy must fail and not look whole.
        if (!parts.length) throw new Error("The repository changed while it was being copied");
        return joined(parts.map(({ data }) => new Uint8Array(data)));
      };
      return [
        ["HEAD", () => `ref: ${MAIN}\n`],
        ["config", () => "[core]\n\trepositoryformatversion = 0\n\tbare = true\n"],
        [MAIN, () => `${commit}\n`],
        ...objects.map(({ path }) => [path.slice(gitdir.length + 1), () => read(path)]),
      ];
    },
    /** Whether `commit` is in this desk's history. */
    has: async (commit) => reaches(await head(), commit),
    init: () => git.init({ ...at, bare: true, defaultBranch: BRANCH }),

    // Commits `files`, each `{path, content}` with null content to remove it, and returns the commit.
    async commit(files, message, by) {
      const parent = await head();
      let tree = parent && (await git.readCommit({ ...at, oid: parent })).commit.tree;
      for (const { path, content } of files) tree = await edit(tree, path.split("/"), content === null ? null : text.encode(content));
      tree ??= await git.writeTree({ ...at, tree: [] });
      return git.commit({ ...at, ref: MAIN, message, tree, parent: parent ? [parent] : [], author: authorOf(by), committer: authorOf() });
    },

    /** Calls `each(path, name, at)` for every Markdown file changed after the commit `until`, newest first: who wrote that commit, and when. A very long history is read only so far back. */
    async changes(until, each) {
      const markdown = async (was, is, folder, found) => {
        if (was === is) return found;
        const [before, after] = (await Promise.all([was, is].map(entries))).map((list) => new Map(list.map((entry) => [entry.path, entry])));
        for (const path of new Set([...before.keys(), ...after.keys()])) {
          const [a, b] = [before.get(path), after.get(path)];
          if (a?.oid === b?.oid) continue;
          const inside = (one) => (one?.type === "tree" ? one.oid : null);
          if (inside(a) || inside(b)) await markdown(inside(a), inside(b), `${folder}${path}/`, found);
          if (path.endsWith(".md") && b?.type === "blob") found.push(folder + path);
        }
        return found;
      };
      let oid = await head();
      for (let far = 0; oid && oid !== until && far < 2000; far += 1) {
        const { commit } = await git.readCommit({ ...at, oid });
        const parent = commit.parent[0];
        const was = parent ? (await git.readCommit({ ...at, oid: parent })).commit.tree : null;
        for (const path of await markdown(was, commit.tree, "", [])) each(path, plain(commit.author.name), commit.author.timestamp * 1000);
        oid = parent;
      }
    },

    // Sends every commit `remote` doesn't have. A long history goes `batch` commits at a time, because each push is built in memory.
    async push({ url, authorization }, { from = null, batch = 20 } = {}) {
      const to = await head();
      const waiting = [];
      for (let oid = to; oid && oid !== from; oid = (await git.readCommit({ ...at, oid })).commit.parent[0] ?? null) waiting.push(oid);
      waiting.reverse();
      for (let next = Math.min(batch, waiting.length); waiting.length; next = Math.min(next + batch, waiting.length)) {
        await git.writeRef({ ...at, ref: "refs/heads/sending", value: waiting[next - 1], force: true });
        await git.push({ ...at, http: within(20), url, ref: "sending", remoteRef: MAIN, headers: { authorization } }).catch((error) => {
          // An earlier try can have landed this batch and later ones. Only the last batch says whether the repository has gone another way.
          if (error.code !== "PushRejectedError" || next === waiting.length) throw error;
        });
        if (next === waiting.length) break;
      }
      return to;
    },

    /** What `remote` has: each branch and tag, and its commit. */
    async refs({ url, authorization }) {
      const all = await git.listServerRefs({ http: within(20), url, protocolVersion: 1, headers: { authorization } });
      return new Map(all.filter(({ ref }) => ref.startsWith("refs/")).map(({ ref, oid }) => [ref, oid]));
    },

    // The Markdown files in `commit`, as a map of path to blob.
    async files(commit) {
      const found = new Map();
      const walk = async (tree, folder) => {
        for (const { path, oid, type } of await entries(tree)) {
          if (type === "tree") await walk(oid, `${folder}${path}/`);
          else if (type === "blob" && path.endsWith(".md")) found.set(folder + path, oid);
        }
      };
      if (commit) await walk((await git.readCommit({ ...at, oid: commit })).commit.tree, "");
      return found;
    },

    read: async (oid) => new TextDecoder().decode((await git.readBlob({ ...at, oid })).blob),

    /** Downloads all that `remote` has beside what is here. The desk doesn't change yet, because a download can fail halfway. Returns its last commit, or null when it has none, and `take`, which makes this repository
     * that one, at once. With `from`, a commit this repository has all of, only what is new comes. When `from` is no longer in its history all of it comes, so nothing they took out of that is kept here. Git sends one pack, which is taken apart here: reading a single object from a pack means loading all of it, every time. */
    async restore(remote, from = null) {
      const objects = new Set();
      // A repository that can't send only a part is asked for all of it.
      let fetched = from && (await download(remote, objects, from).catch((error) => { if (error.name === "TimeoutError") throw error; }).finally(clear));
      const whole = !(fetched && (await reaches(fetched, from)));
      if (whole) {
        objects.clear();
        fetched = await download(remote, objects).finally(clear);
      }
      return {
        head: fetched,
        take() {
          if (!fetched) return;
          if (whole) for (const { path } of sql.exec("SELECT path FROM files WHERE part = 0 AND data IS NOT NULL AND path LIKE ?", `${gitdir}/objects/%`).toArray()) if (!objects.has(path)) sql.exec("DELETE FROM files WHERE path = ?", path);
          at.fs.writeText(`${gitdir}/${MAIN}`, `${fetched}\n`);
        },
      };
    },
  };
}

// An object as Git keeps it in a file of its own.
async function loose(type, object) {
  const body = typeof object === "string" ? text.encode(object) : object;
  const stream = new Blob([`${type} ${body.byteLength}\0`, body]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
