// One desk's Git repository, without a working tree: every save is one commit, written straight into the object's database and then pushed.
import git from "isomorphic-git";
import web from "isomorphic-git/http/web";
import { sqlFiles } from "./files.js";
import { joined } from "./zip.js";

const gitdir = "/git";
const BRANCH = "main";
export const MAIN = `refs/heads/${BRANCH}`;
const text = new TextEncoder();
// A stalled request must fail, because everything else on the desk waits behind it.
const within = (seconds) => ({ request: (options) => web.request({ ...options, signal: AbortSignal.timeout(seconds * 1000) }) });
const AUTHOR = { name: "Desk", email: "desk@users.noreply.ouro.bot" };

export function openRepo(sql) {
  const at = { fs: sqlFiles(sql), gitdir };
  const head = () => git.resolveRef({ ...at, ref: BRANCH }).catch((error) => { if (error.code === "NotFoundError") return null; throw error; });
  const entries = async (tree) => (tree ? (await git.readTree({ ...at, oid: tree })).tree : []);

  // The tree `oid` with `bytes` at `path`, or without that file when `bytes` is null. Null when nothing is left in it.
  async function edit(oid, [name, ...rest], bytes) {
    const others = await entries(oid);
    const old = others.find((entry) => entry.path === name);
    const kept = others.filter((entry) => entry !== old);
    const next = rest.length ? await edit(old?.oid, rest, bytes) : bytes && (await git.writeBlob({ ...at, blob: bytes }));
    if (next) kept.push(rest.length ? { mode: "040000", path: name, oid: next, type: "tree" } : { mode: "100644", path: name, oid: next, type: "blob" });
    return kept.length ? git.writeTree({ ...at, tree: kept }) : null;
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
        ["HEAD", () => `ref: refs/heads/${BRANCH}\n`],
        ["config", () => "[core]\n\trepositoryformatversion = 0\n\tbare = true\n"],
        [`refs/heads/${BRANCH}`, () => `${commit}\n`],
        ...objects.map(({ path }) => [path.slice(gitdir.length + 1), () => read(path)]),
      ];
    },
    clear: () => sql.exec("DELETE FROM files"),
    has: (commit) => git.readCommit({ ...at, oid: commit }).then(() => true, (error) => { if (error.code === "NotFoundError") return false; throw error; }),
    init: () => git.init({ ...at, bare: true, defaultBranch: BRANCH }),

    // Commits `files`, each `{path, content}` with null content to remove it, and returns the commit.
    async commit(files, message) {
      const parent = await head();
      let tree = parent && (await git.readCommit({ ...at, oid: parent })).commit.tree;
      for (const { path, content } of files) tree = await edit(tree, path.split("/"), content === null ? null : text.encode(content));
      tree ??= await git.writeTree({ ...at, tree: [] });
      return git.commit({ ...at, ref: BRANCH, message, tree, parent: parent ? [parent] : [], author: AUTHOR });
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
          else if (path.endsWith(".md")) found.set(folder + path, oid);
        }
      };
      if (commit) await walk((await git.readCommit({ ...at, oid: commit })).commit.tree, "");
      return found;
    },

    read: async (oid) => new TextDecoder().decode((await git.readBlob({ ...at, oid })).blob),

    // Fills an empty store from the desk's repository and returns its last commit, or null when it has none. Git sends one pack, which is taken apart here: reading a single object from a pack means
    // loading all of it, every time.
    async restore({ url, authorization }) {
      const cache = {};
      const { fetchHead } = await git.fetch({ ...at, http: within(120), url, cache, ref: BRANCH, remoteRef: BRANCH, singleBranch: true, tags: false, headers: { authorization } });
      if (!fetchHead) return null;
      const files = at.fs.promises;
      const packs = `${gitdir}/objects/pack`;
      for (const pack of (await files.readdir(packs)).filter((name) => name.endsWith(".pack"))) {
        const { oids } = await git.indexPack({ ...at, dir: packs, filepath: pack, cache });
        for (const oid of oids) {
          const { type, object } = await git.readObject({ ...at, oid, format: "content", cache });
          await files.writeFile(`${gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`, await loose(type, object));
        }
        for (const end of ["pack", "idx"]) await files.unlink(`${packs}/${pack.replace(/pack$/, end)}`);
      }
      await git.writeRef({ ...at, ref: `refs/heads/${BRANCH}`, value: fetchHead, force: true });
      return fetchHead;
    },
  };
}

// An object as Git keeps it in a file of its own.
async function loose(type, object) {
  const body = typeof object === "string" ? text.encode(object) : object;
  const stream = new Blob([`${type} ${body.byteLength}\0`, body]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
