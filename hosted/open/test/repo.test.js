// A desk's repository by itself, against real Git and what `git log` says, with each download counted.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import { sha1 } from "../src/pack.js";
import { openRepo } from "../src/repo.js";

let clock = 1_798_000_000;
const run = (at, who, input, ...command) => execFileSync("git", ["-C", at, "-c", `user.name=${who}`, "-c", "user.email=x@example.com", "-c", "gc.auto=0", ...command], { input, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_DATE: `${(clock += 1)} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` } }).toString().trim();

// GitHub, as far as a download or a push goes.
const taken = [];
const { fetch } = globalThis;
test.beforeEach(() => { globalThis.fetch = answer; });
test.afterEach(() => { globalThis.fetch = fetch; });
/** GitHub, but asked for a folder or commit by name it does `instead`. */
const byName = (instead) => (globalThis.fetch = (url, options = {}) => (typeof options.body === "string" && options.body.includes("filter tree:0") ? instead(options.signal, () => answer(url, options)) : answer(url, options)));
async function answer(url, { body, headers } = {}) {
  const [, at, first, second] = /^http:\/\/hub(.*?)\/(?:info\/refs\?service=git-([\w-]+)|git-([\w-]+))$/.exec(url);
  const service = first ?? second;
  const child = spawn("git", ["-c", "uploadpack.allowFilter=true", "-c", "uploadpack.allowAnySHA1InWant=true", "-c", "receive.autogc=false", service, "--stateless-rpc", ...(first ? ["--advertise-refs"] : []), at], { env: { ...process.env, GIT_PROTOCOL: new Headers(headers).get("git-protocol") ?? "" }, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => {});
  child.stdin.end(body && Buffer.from(await new Response(body).arrayBuffer()));
  const sent = Buffer.concat(await Array.fromAsync(child.stdout));
  if (second === "upload-pack") taken.push(sent.length);
  const line = `# service=git-${service}\n`;
  return new Response(first ? Buffer.concat([Buffer.from(`${(line.length + 4).toString(16).padStart(4, "0")}${line}0000`), sent]) : sent);
}
/** Cloudflare's storage, on Node's SQLite. */
function storage() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query, ...values) {
    const one = db.prepare(query);
    const rows = /^\s*SELECT/.test(query) ? one.all(...values).map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, value instanceof Uint8Array ? value.slice().buffer : value]))) : (one.run(...values), []);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } };
  return {
    sql, async sync() {},
    transactionSync(work) {
      db.exec("BEGIN");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

/** An empty repository on GitHub, and a desk that is in it, held in part or whole. */
function begin(t, part) {
  const hub = mkdtempSync(join(tmpdir(), "desk-repo-"));
  t.after(() => rmSync(hub, { recursive: true, force: true }));
  mkdirSync(hub, { recursive: true });
  run(hub, "x", "", "init", "-q", "--bare", "-b", "main");
  const git = (...command) => run(hub, "x", "", ...command);
  const remote = { url: `http://hub${hub}`, authorization: "", part: part ? "1" : null };
  const store = storage();
  const repo = openRepo(store, async () => (part ? remote : null));
  let sent = null;
  return {
    git, remote, repo, store: store.sql, storage: store,
    /** One commit on `parents` with `files`, path to text, or with the folders of the commit `like`. */
    commit(who, parents, files = {}, like = parents[0]) {
      const index = { ...process.env, GIT_INDEX_FILE: join(hub, "next") };
      const at = (input, ...command) => execFileSync("git", ["-C", hub, ...command], { input, env: index, stdio: ["pipe", "pipe", "pipe"] }).toString().trim();
      at("", "read-tree", ...(like ? [like] : ["--empty"]));
      for (const [path, text] of Object.entries(files)) at("", "update-index", "--add", "--cacheinfo", `100644,${at(text, "hash-object", "-w", "--stdin")},${path}`);
      return run(hub, who, "", "commit-tree", at("", "write-tree"), ...parents.flatMap((one) => ["-p", one]), "-m", "Save");
    },
    push: (commit) => git("update-ref", "refs/heads/main", commit),
    /** Takes in what is there, as a desk does, and answers who it says changed what. */
    async look() {
      taken.length = 0;
      const was = sent;
      const { head, whole, take } = await repo.restore(remote, sent);
      await repo.init();
      take();
      sent = head;
      const names = {};
      await repo.changes(was, (path, name) => { assert.ok(!(path in names), `${path} is told twice`); names[path] = name; });
      repo.rest();
      const notes = Object.fromEntries(await repo.files(head));
      const real = Object.fromEntries(git("ls-tree", "-r", head).split("\n").filter(Boolean).map((line) => /^\d+ blob (\w+)\t(.*)$/.exec(line).slice(1).reverse()).filter(([path]) => path.endsWith(".md")));
      assert.deepEqual(notes, real, "every note is as it is on GitHub");
      const news = new Set(was ? git("rev-list", head, `^${was}`).split("\n") : []);
      const touched = [...new Set(was ? git("log", "-m", "--format=", "--name-only", `${was}..${head}`).split("\n") : [])].filter((path) => path in real);
      const right = Object.fromEntries(touched.map((path) => [path, git("log", "-1", "--format=%H %an", head, "--", path).split(" ")]).filter(([, [oid]]) => news.has(oid)).map(([path, [, name]]) => [path, name]));
      return { names: Object.fromEntries(Object.entries(names).filter(([path]) => path in real)), right, whole, bytes: taken.reduce((sum, one) => sum + one, 0), asked: taken.length };
    },
    async save(path, content) {
      await repo.commit([{ path, content }], "Save", { name: "Loc" });
      sent = await repo.push(remote, { from: sent });
    },
  };
}
/** `many` commits in many folders, with a desk that began at the last of them. */
async function long(t, { part = true, many = 1500 } = {}) {
  const desk = begin(t, part);
  run(desk.git("rev-parse", "--absolute-git-dir"), "x", Array.from({ length: many }, (_, n) => `commit refs/heads/main\nauthor Old <x@example.com> ${1_700_000_000 + n} +0000\ncommitter Old <x@example.com> ${1_700_000_000 + n} +0000\ndata 4\nSave\nM 100644 inline a${n % 30}/b${n % 97}/n${n % 7}.md\ndata ${String(n * 7919).length}\n${n * 7919}\n\n`).join(""), "fast-import", "--quiet");
  desk.git("repack", "-qadb");
  const first = await desk.look();
  assert.ok(first.whole);
  return { ...desk, first, main: desk.git("rev-parse", "main") };
}

test("a branch that began before a desk held in part did costs what it adds, and is by who made it, again and again", async (t) => {
  const desk = await long(t);
  let { main } = desk;
  for (const back of [1, 5, 18, 400]) {
    const branch = desk.commit("Cat", [`${main}~${back}`], { [`branch/${back}.md`]: "Cat's\n", "a1/b1/new.md": `${back}\n` });
    const eve = desk.commit("Eve", [main], { [`eve/${back}.md`]: "Eve's\n" });
    main = desk.commit("Dan", [eve, branch], { [`eve/${back}.md`]: "Eve's\n", [`branch/${back}.md`]: "Cat's\n", "a1/b1/new.md": `${back}\n` });
    desk.push(main);
    const { names, right, whole, bytes, asked } = await desk.look();
    assert.deepEqual(names, { [`branch/${back}.md`]: "Cat", "a1/b1/new.md": "Cat", [`eve/${back}.md`]: "Eve" });
    assert.deepEqual(names, right);
    assert.ok(!whole && bytes < desk.first.bytes / 10 && asked <= 6, `${back} back: whole ${whole}, ${bytes} of ${desk.first.bytes} bytes in ${asked} downloads`);
  }
});

test("an undo together with an older branch costs what they change, and both are by who made them", async (t) => {
  const desk = await long(t);
  const changed = desk.commit("Ben", [desk.main], { "a1/b1/n1.md": "a mistake\n" });
  desk.push(changed);
  await desk.look();
  // Back to folders that are only in the history before the desk began.
  const undone = desk.commit("Ann", [changed], {}, `${desk.main}~3`);
  const branch = desk.commit("Cat", [`${desk.main}~9`], { "branch/one.md": "Cat's\n" });
  desk.push(desk.commit("Dan", [undone, branch], { "branch/one.md": "Cat's\n" }));
  desk.git("repack", "-qadb");
  const { names, right, whole, bytes } = await desk.look();
  assert.deepEqual(names, right);
  assert.equal(names["branch/one.md"], "Cat");
  assert.ok(!whole && bytes < desk.first.bytes / 10, `whole ${whole}, ${bytes} of ${desk.first.bytes} bytes`);
});

test("a change from a clock that is far behind is by who made it, however long the history is", async (t) => {
  const desk = await long(t, { part: false, many: 2100 });
  const now = clock;
  clock = 1_600_000_000;
  desk.push(desk.commit("Eve", [desk.main], { "eve.md": "Eve's\n" }));
  clock = now;
  assert.deepEqual((await desk.look()).names, { "eve.md": "Eve" });
});

test("work that was undone and is put back, commit by commit, is asked for together", async (t) => {
  const desk = begin(t, true);
  const start = desk.commit("Old", [], Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`a${n % 6}/b${n % 10}/n${n}.md`, `${n}\n`])), null);
  const work = (on) => Array.from({ length: 120 }).reduce((last, _, n) => desk.commit(["Ann", "Ben", "Cat"][n % 3], [last], { [`a${n % 6}/b${n % 10}/n${n % 60}.md`]: `better ${n}\n` }), on);
  const undone = desk.commit("Dan", [work(start)], {}, start);
  desk.push(undone);
  await desk.look();
  desk.push(work(undone));
  desk.git("repack", "-qadb");
  const { names, right, whole, asked } = await desk.look();
  assert.equal(Object.keys(right).length, 60);
  assert.deepEqual(names, right);
  assert.ok(!whole && asked <= 8, `whole ${whole}, ${asked} downloads`);
});

// An open connection keeps Node running, and an AbortSignal's own timer doesn't, so without `open` the test could end before the answer is given up on.
const stopped = (signal) => new Promise((_, reject) => {
  const open = setInterval(() => {}, 1000);
  signal.addEventListener("abort", () => { clearInterval(open); reject(signal.reason); });
});
for (const [how, instead, most] of [
  ["refuses", async () => new Response("Busy", { status: 503 }), 2000],
  ["hangs up", async () => { throw new TypeError("fetch failed"); }, 2000],
  ["never answers", stopped, 7000],
  ["sends a little at a time", async (signal) => new Response(new ReadableStream({ start: (to) => signal.addEventListener("abort", () => to.error(signal.reason)), pull: async (to) => { await new Promise((next) => setTimeout(next, 200)); if (!signal.aborted) to.enqueue(Buffer.from("0005\x02")); } })), 7000],
]) test(`when GitHub ${how} while Desk finds out who changed what, only the name is missing, and saves go on`, async (t) => {
  const desk = await long(t);
  const cat = desk.commit("Cat", [`${desk.main}~9`], { "a1/b1/new.md": "Cat's\n" });
  desk.push(desk.commit("Dan", [desk.main, cat], { "a1/b1/new.md": "Cat's\n" }));
  byName(instead);
  const began = Date.now();
  const { names, whole } = await desk.look();
  assert.ok(!whole && Date.now() - began < most + 3000, `it took ${Date.now() - began} ms`);
  assert.ok(!names["a1/b1/new.md"] || names["a1/b1/new.md"] === "Cat", "no name rather than a wrong one");
  await desk.save("a1/b1/mine.md", "Mine\n");
  assert.equal(desk.git("show", "main:a1/b1/mine.md"), "Mine");
  // An undo needs folders that aren't here. Without them nothing changes, and it is taken in when GitHub answers again.
  const before = await desk.repo.head();
  desk.push(desk.commit("Eve", ["main"], {}, `${desk.main}~40`));
  desk.git("repack", "-qadb");
  if (most < 7000) {
    await assert.rejects(desk.look());
    assert.equal(await desk.repo.head(), before);
    await desk.repo.files(before);
  }
  globalThis.fetch = answer;
  const after = await desk.look();
  assert.deepEqual(after.names, after.right);
});

test("a branch that was brought up to date many times before a desk held in part began is asked for together", async (t) => {
  const desk = begin(t, true);
  let main = desk.commit("Old", [], Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`t${n % 20}/k${n % 40}/n${n}.md`, `${n}\n`])), null);
  const line = [main];
  const change = (n) => ({ [`t${n % 20}/k${n % 40}/n${n}.md`]: `main ${n}\n` });
  for (let n = 0; n < 130; n += 1) line.push((main = desk.commit("Old", [main], change(n))));
  desk.push(main);
  desk.git("repack", "-qadb");
  await desk.look();
  let pat = desk.commit("Pat", [line[1]], { "pat/first.md": "Pat's\n" });
  for (let n = 0; n < 40; n += 1) {
    const upto = 1 + (n + 1) * 3;
    pat = desk.commit("Pat", [pat, line[upto]], Object.assign({}, ...[1, 2, 3].map((k) => change(upto - k))));
    pat = desk.commit("Pat", [pat], { [`t${n % 20}/k${(n + 7) % 40}/pat-${n}.md`]: `Pat ${n}\n` });
  }
  desk.push(run(desk.git("rev-parse", "--absolute-git-dir"), "Pat", "", "commit-tree", desk.git("merge-tree", "--write-tree", pat, main), "-p", pat, "-p", main, "-m", "Merge"));
  const { names, right, whole, asked } = await desk.look();
  assert.equal(Object.keys(right).length, 41);
  assert.deepEqual(names, right);
  assert.ok(!whole && asked <= 20, `whole ${whole}, ${asked} downloads`);
});

for (const part of [true, false]) test(`a file where a folder must go stays, under another name, and saves reach GitHub from a desk held ${part ? "in part" : "whole"}`, async (t) => {
  const desk = begin(t, part);
  desk.push(desk.commit("Old", [], { notes: "a plain file\n", "x.md": "# X\n" }, null));
  await desk.look();
  await desk.save("notes/one.md", "One\n");
  await desk.save("notes/two.md", "Two\n");
  const [, moved] = /^(notes-\w+)$/m.exec(desk.git("ls-tree", "-r", "--name-only", "main"));
  assert.deepEqual([desk.git("show", `main:${moved}`), desk.git("show", "main:notes/one.md"), desk.git("show", "main:notes/two.md")], ["a plain file", "One", "Two"]);
  assert.equal(desk.git("fsck", "--full", "--no-dangling", "--no-progress"), "");
});

test("an undo deep in a desk held in part holds a save up for 15 seconds at most when GitHub is slow", async (t) => {
  const desk = begin(t, true);
  const first = desk.commit("Old", [], { "a/b/c/d/e/f/x.md": "one\n", "y.md": "Y\n" }, null);
  const second = desk.commit("Old", [first], { "a/b/c/d/e/f/x.md": "two\n" });
  desk.push(second);
  desk.git("repack", "-qadb");
  await desk.look();
  desk.push(desk.commit("Eve", [second], {}, first));
  desk.git("repack", "-qadb");
  let asked = 0;
  byName(async (signal, go) => { asked += 1; await Promise.race([new Promise((next) => setTimeout(next, 4000)), stopped(signal)]); return go(); });
  const began = Date.now();
  await assert.rejects(desk.look(), { name: "TimeoutError" });
  assert.ok(asked > 2 && Date.now() - began < 18_000, `${asked} requests, ${Date.now() - began} ms`);
  assert.equal(await desk.repo.head(), second);
  // What the next try does.
  globalThis.fetch = answer;
  assert.ok((await desk.repo.restore(desk.remote)).whole);
});

for (const part of [true, false]) test(`a download that is cut off or damaged changes nothing on a desk held ${part ? "in part" : "whole"}`, async (t) => {
  const desk = begin(t, part);
  const first = desk.commit("Old", [], { "a/x.md": "# X\n", "a/y.md": "# Y\n" }, null);
  desk.push(first);
  const spoil = (how) => (globalThis.fetch = async (url, options) => {
    const response = await answer(url, options);
    const bytes = Buffer.from(await response.arrayBuffer());
    const at = bytes.indexOf("PACK");
    return new Response(at < 0 ? bytes : how(bytes, at));
  });
  const ways = [(bytes, at) => bytes.subarray(0, at + 40), (bytes) => bytes.subarray(0, -30), (bytes, at) => { bytes[at + 30] ^= 4; return bytes; }];
  for (const way of ways) {
    spoil(way);
    await assert.rejects(desk.repo.restore(desk.remote), /can't read/);
    assert.equal(await desk.repo.head(), null);
  }
  globalThis.fetch = answer;
  await desk.look();
  const notes = await desk.repo.files(first);
  desk.push(desk.commit("Ann", [desk.commit("Ann", [first], { "a/x.md": "# Z\n" })], { "b/z.md": "# Z\n" }));
  for (const way of ways) {
    spoil(way);
    await assert.rejects(desk.repo.restore(desk.remote, first), /can't read/);
    assert.equal(await desk.repo.head(), first);
    assert.deepEqual(await desk.repo.files(first), notes);
  }
  globalThis.fetch = answer;
  assert.deepEqual((await desk.look()).names, { "a/x.md": "Ann", "b/z.md": "Ann" });
});

test("a folder that is damaged where it is kept isn't taken for what it was", async (t) => {
  const desk = begin(t, false);
  const first = desk.commit("Old", [], { "a/x.md": "# X\n" }, null);
  desk.push(first);
  await desk.look();
  const pathOf = (oid) => `/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
  const [root, inside] = [desk.git("rev-parse", "main:"), desk.git("rev-parse", "main:a")];
  desk.store.exec("UPDATE files SET data = (SELECT data FROM files WHERE path = ?) WHERE path = ?", pathOf(inside), pathOf(root));
  await assert.rejects(desk.repo.files(first), /is damaged/);
});

for (const count of [20, 45]) test(`old versions of a small folder of ${count} notes share space even beside a loose object cut off mid-write`, async (t) => {
  const storageHere = storage();
  const store = storageHere.sql;
  const repo = openRepo(storageHere);
  const objects = new Map();
  const put = (oid, data) => store.exec("INSERT INTO files VALUES (?, 0, ?, ?)", `/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`, `/git/objects/${oid.slice(0, 2)}`, data);
  const entries = Array.from({ length: count }, (_, n) => Buffer.concat([Buffer.from(`100644 file-${100 + n}.md\0`), Buffer.from(sha1(String(n)), "hex")]));
  for (let version = 0; version < 100; version += 1) {
    const body = Buffer.concat(entries);
    const tree = Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]);
    const oid = sha1(tree);
    objects.set(oid, tree);
    put(oid, deflateSync(tree));
    entries[10].set(Buffer.from(sha1(`change ${version}`), "hex"), entries[10].length - 20);
  }
  const cut = deflateSync(Buffer.concat(entries)).subarray(0, -1);
  put("0".repeat(40), cut);
  const errors = t.mock.method(console, "error", () => {});
  const size = () => store.exec("SELECT (SELECT sum(length(data)) FROM files) + (SELECT coalesce(sum(length(data)), 0) FROM pieces) AS bytes").one().bytes;
  const before = size();
  await repo.compact();
  assert.equal(errors.mock.calls[0].arguments[0].code, "Z_BUF_ERROR");
  assert.ok(size() < before / 2);
  for (const [path, read] of openRepo(storageHere).folder("main")) {
    if (!path.startsWith("objects/")) continue;
    const oid = path.slice(8).replace("/", "");
    if (oid === "0".repeat(40)) assert.deepEqual(Buffer.from(read()), cut);
    else assert.deepEqual(inflateSync(read()), objects.get(oid));
    objects.delete(oid);
  }
  assert.equal(objects.size, 0);
});

for (const part of [true, false]) test(`an imported folder held ${part ? "in part" : "whole"} keeps its other files through saves, undo and replacement`, async (t) => {
  const desk = begin(t, part);
  const paths = Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`month/${n}.md`, `${n}\n`]));
  const first = desk.commit("Ann", [], paths, null);
  desk.push(first);
  const take = async () => (await desk.repo.restore(desk.remote)).take();
  await take();
  const reopened = openRepo(desk.storage, async ({ folders } = {}) => (part || folders ? desk.remote : null));
  const path = "month/139.md";
  const changed = await reopened.commit([{ path, content: null }], "Forget");
  // A lost piece can break both the remote folder and an edit GitHub hasn't seen.
  const { id } = desk.store.exec(`SELECT part.value AS id FROM files, json_each(files.data) AS list
    JOIN pieces AS run ON run.id = list.value JOIN json_each(run.data) AS part
    WHERE typeof(files.data) = 'text' GROUP BY part.value HAVING count(*) = 2 LIMIT 1`).one();
  desk.store.exec("DELETE FROM pieces WHERE id = ?", id);
  await reopened.push(desk.remote, { from: first });
  assert.equal(desk.git("show", `main^:${path}`), "139");
  assert.equal(desk.git("ls-tree", "-r", "--name-only", "main").split("\n").length, 199);
  const undo = await reopened.commit([{ path, content: paths[path] }], "Put it back");
  await reopened.push(desk.remote, { from: changed });
  assert.equal(desk.git("rev-parse", `${undo}^{tree}`), desk.git("rev-parse", `${first}^{tree}`));
  assert.equal(desk.git("fsck", "--full", "--no-dangling", "--no-progress"), "");
  desk.push(desk.commit("Ann", [], { "new.md": "New\n" }, null));
  const replacement = await reopened.restore(desk.remote);
  assert.equal((await reopened.files(undo)).size, 200, "a stopped download leaves every piece in place");
  replacement.take();
  assert.deepEqual([...(await reopened.files(replacement.head)).keys()], ["new.md"]);
  assert.equal(desk.store.exec("SELECT count(*) AS n FROM pieces").one().n, 0, "no old content remains after a rewrite");
});

test("a failed listing replacement leaves no pieces behind and Git can retry it", async (t) => {
  const { repo, store } = begin(t, false);
  const first = await repo.commit(Array.from({ length: 40 }, (_, n) => ({ path: `${n}.md`, content: `${n}` })), "First");
  const count = () => store.exec("SELECT count(*) AS n FROM pieces").one().n;
  const before = count();
  const exec = store.exec;
  let failures = Infinity;
  store.exec = (query, ...values) => {
    if (query.startsWith("INSERT OR REPLACE INTO files") && failures-- > 0) throw new Error("Listing write failed");
    return exec(query, ...values);
  };
  const save = () => repo.commit([{ path: "more.md", content: "More" }], "Second");
  await assert.rejects(save(), /Listing write failed/);
  assert.equal(await repo.head(), first);
  assert.equal(count(), before);
  failures = 1;
  assert.equal((await repo.files(await save())).size, 41);
  assert.ok(failures <= 0);
});

test("fifty saves from the same revision don't walk a growing history fifty times", async (t) => {
  const desk = begin(t, false);
  const { repo, store } = desk;
  const first = await repo.commit([{ path: "first.md", content: "Start\n" }], "First");
  const exec = store.exec;
  let reads = 0;
  store.exec = (query, ...values) => {
    if (query.startsWith("SELECT data") && typeof values[0] === "string" && values[0].startsWith("/git/objects/")) reads += 1;
    return exec(query, ...values);
  };
  let head;
  for (let n = 0; n < 50; n += 1) {
    assert.ok(await repo.has(first));
    head = await repo.commit([{ path: `notes/${n}.md`, content: `Text ${n}\n` }], "Save");
  }
  t.diagnostic(`${reads} object reads for 50 saves`);
  assert.ok(reads > 0 && reads < 50 * 6);
  assert.equal(await repo.has(head, first), false);
  assert.equal(await repo.has(first), true);
  const other = desk.commit("Sam", [], { "unrelated.md": "Other\n" });
  desk.push(other);
  (await repo.restore(desk.remote)).take();
  assert.equal(await repo.has(first), false);
  assert.equal(await repo.has(other), true);
});

test("Git accepts the names, sort order, authors and empty tree left by edits", async (t) => {
  const { repo, git, remote } = begin(t, false);
  const paths = ["trip/z.md", "trip.md", "trip0.md", "\u{10000}.md", "\ue000.md", "caf\u00e9.md"];
  const first = await repo.commit(paths.map((path) => ({ path, content: path })), "First", { name: "Jo", at: 1_798_000_000_000 });
  for (const name of ["..", ".git", ".GIT ", "git~1", "a\\b", ".g\u200cit"]) {
    await assert.rejects(repo.commit([{ path: `${name}/x.md`, content: "Not a note" }], "Unsafe"));
    assert.equal(await repo.head(), first);
  }
  await repo.commit(paths.map((path) => ({ path, content: null })), "Last");
  await repo.push(remote);
  assert.equal(git("fsck", "--strict"), "");
  assert.equal(git("log", "-1", "--format=%an %at %cn %ct %s", first), "Jo 1798000000 Desk 1798000000 First");
  for (const path of paths) assert.equal(git("show", `${first}:${path}`), path);
  assert.equal(git("ls-tree", "main"), "");
});

for (const failure of ["branch", "second part"]) test(`a failed write of the ${failure} keeps earlier saves and can be tried again`, async (t) => {
  const { repo, store, git, remote } = begin(t, false);
  const first = await repo.commit([{ path: "one.md", content: "One\n" }], "First");
  const content = randomBytes(50_000).toString("hex");
  const save = () => repo.commit([{ path: "two.md", content }], "Second");
  const exec = store.exec;
  let failures = Infinity;
  store.exec = (query, ...values) => {
    const [path, part] = values;
    if (query.startsWith("INSERT INTO files") && (failure === "branch" ? path === "/git/refs/heads/main" : part === 1) && failures-- > 0) throw new Error("Write failed");
    return exec(query, ...values);
  };
  await assert.rejects(save(), /Write failed/);
  assert.equal(await repo.head(), first);
  assert.equal(await repo.push(remote), first);
  assert.equal(git("show", "main:one.md"), "One");
  failures = 1;
  const second = await save();
  assert.ok(failures <= 0, "Git retried a transient failure");
  assert.equal(await repo.push(remote, { from: first }), second);
  assert.equal(git("show", "main:two.md"), content);
  assert.equal(git("rev-list", "--count", "main"), "2");
  assert.equal(git("fsck", "--strict"), "");
});

test("a failed download replacing a one-part object leaves the previous history readable", async (t) => {
  const desk = begin(t, false);
  const first = desk.commit("Sam", [], { "one.md": "One\n" });
  desk.push(first);
  await desk.look();
  const exec = desk.store.exec;
  desk.store.exec = (query, ...values) => {
    if (query.startsWith("INSERT INTO files") && values[0] === `/git/objects/${first.slice(0, 2)}/${first.slice(2)}`) throw new Error("Write failed");
    return exec(query, ...values);
  };
  await assert.rejects(desk.repo.restore(desk.remote), /Write failed/);
  desk.repo.rest();
  assert.equal(await desk.repo.has(first), true);
  assert.equal(await desk.repo.find(first, "one.md"), desk.git("rev-parse", "main:one.md"));
});

test("a folder's names come as Git has them, and one that isn't safe on a computer is refused", async (t) => {
  const desk = begin(t, false);
  const first = desk.commit("Old", [], { "a b/caf\u00e9 \u2615.md": "# X\n", ":x.md": "# Y\n", ".github/z.md": "# Z\n" }, null);
  desk.push(first);
  await desk.repo.restore(desk.remote).then(({ take }) => take());
  assert.deepEqual([...(await desk.repo.files(first)).keys()].sort(), [".github/z.md", ":x.md", "a b/caf\u00e9 \u2615.md"]);
  // Put together here, because Git makes no such folder itself.
  const blob = desk.git("rev-parse", "main::x.md");
  for (const name of ["..", ".git", ".GIT ", "git~1", "a\\b", ".g\u200cit"]) {
    const tree = execFileSync("git", ["-C", desk.git("rev-parse", "--absolute-git-dir"), "hash-object", "-t", "tree", "-w", "--stdin", "--literally"], { input: Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(blob, "hex")]) }).toString().trim();
    const commit = desk.git("commit-tree", tree, "-m", "Save");
    desk.push(commit);
    await assert.rejects(desk.repo.restore(desk.remote).then(({ take }) => { take(); return desk.repo.files(commit); }), /isn't safe/, name);
  }
});

test("everything a download brought is stored before the desk goes on", async (t) => {
  const desk = begin(t);
  desk.push(desk.commit("Ann", [], Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`${n}.md`, `# Note ${n}\n`])), null));
  let [written, stored] = [0, 0];
  const store = storage();
  const exec = store.sql.exec;
  store.sql.exec = (query, ...values) => { if (/^\s*INSERT/.test(query)) written += 1; return exec(query, ...values); };
  store.sync = async () => { stored = written; };
  const repo = openRepo(store);
  await repo.restore(desk.remote);
  assert.ok(written >= 32);
  assert.equal(stored, written);
});

test("a repository that unpacks to too much is taken in part instead, and what was written until then goes", async (t) => {
  const desk = begin(t, false);
  let last = desk.commit("Ann", [], { "x.md": "# X\n" }, null);
  for (let n = 0; n < 20; n += 1) last = desk.commit("Ann", [last], { "log.txt": `${"some words more ".repeat(20_000)}${n}\n` });
  desk.push(last);
  const { take, whole, part } = await desk.repo.restore({ ...desk.remote, most: 2_000_000 });
  assert.deepEqual([whole, part], [true, true]);
  take();
  assert.equal(desk.repo.count(), 2, "only the last commit and its folder stay");
  assert.deepEqual([...(await desk.repo.files(last)).keys()], ["x.md"]);
});

test("what is too much to unpack makes a desk that is held whole one held in part when it comes later too", async (t) => {
  const desk = begin(t, false);
  const first = desk.commit("Ann", [], { "x.md": "# X\n" }, null);
  desk.push(first);
  await desk.look();
  desk.push(desk.commit("Ann", [first], { "log.txt": "some words more ".repeat(200_000) }));
  const { whole, part } = await desk.repo.restore({ ...desk.remote, most: 2_000_000 }, first);
  assert.deepEqual([whole, part], [true, true]);
  assert.ok(!(await desk.repo.restore(desk.remote, first)).part, "unless there is no limit, as in our own store");
});

test("a note that is damaged here comes again, and one that is nowhere is said to be, and the others come too", async (t) => {
  const desk = begin(t, false);
  const files = Object.fromEntries(["a", "b", "c"].map((name) => [`${name}.md`, `# ${name}\n`]));
  desk.push(desk.commit("Ann", [], files, null));
  await desk.look();
  const [a, b, c] = Object.keys(files).map((path) => desk.git("rev-parse", `main:${path}`));
  const at = (oid) => `/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
  desk.store.exec("DELETE FROM files WHERE path = ?", at(a));
  desk.store.exec("UPDATE files SET data = ? WHERE path = ?", Buffer.from("not what was here"), at(b));
  const nowhere = "f".repeat(40);
  const read = async (...how) => new Map(await Array.fromAsync(desk.repo.read([nowhere, a, b, c], ...how)));
  await assert.rejects(read());
  assert.deepEqual(await read(async () => desk.remote, { keeps: true, most: 3 }), new Map([[a, "# a"], [b, "# b"], [c, "# c"], [nowhere, null]]));
  assert.deepEqual(await Array.fromAsync(desk.repo.read([a, b])), [[a, "# a\n"], [b, "# b\n"]]);
});

test("a desk held whole that has lost something fails before it sends the rest", async (t) => {
  const desk = begin(t, false);
  const first = desk.commit("Old", [], { "x.md": "# X\n" }, null);
  desk.push(first);
  await desk.look();
  const head = await desk.repo.commit([{ path: "lost.md", content: "Lost\n" }], "Save", { name: "Loc" });
  const oid = (await desk.repo.files(head)).get("lost.md");
  desk.store.exec("DELETE FROM files WHERE path = ?", `/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
  let sends = 0;
  globalThis.fetch = (url, options) => { sends += url.endsWith("/git-receive-pack"); return answer(url, options); };
  await assert.rejects(desk.repo.push(desk.remote, { from: first }), { code: "NotFoundError" });
  assert.equal(sends, 0);
});

for (const part of [true, false]) test(`someone who pulls before they push isn't said to have made what others saved, on a desk held ${part ? "in part" : "whole"}`, async (t) => {
  const desk = begin(t, part);
  const start = desk.commit("Dan", [], { "start.md": "one\n" }, null);
  desk.push(start);
  await desk.look();
  await desk.save("ann.md", "Ann's\n");
  const ours = desk.git("rev-parse", "main");
  const dan = desk.commit("Dan", [start], { "dan.md": "Dan's\n", "both.md": "one\n" });
  const after = desk.commit("Eve", [ours], { "eve.md": "Eve's\n", "both.md": "two\n" });
  desk.push(desk.commit("Dan", [dan, after], { "dan.md": "Dan's\n", "both.md": "one and two\n", "eve.md": "Eve's\n", "ann.md": "Ann's\n" }));
  const { names, right } = await desk.look();
  assert.deepEqual(names, { "dan.md": "Dan", "eve.md": "Eve", "both.md": "Dan" });
  assert.deepEqual(names, right);
});

// Changes, undos, merges of older branches, rewritten history and saves of our own, in any order. SEEDS runs more of them.
for (const part of [true, false]) test(`whatever happens on GitHub, a desk held ${part ? "in part" : "whole"} has every note as it is there, and names who \`git log\` names`, { timeout: 3_000_000 }, async (t) => {
  for (let seed = Number(process.env.SEED ?? 0), end = seed + Number(process.env.SEEDS ?? 8); seed < end; seed += 1) {
    let x = seed * 7919 + 1;
    const any = (n) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return (x >> 8) % n; };
    const who = () => ["Ann", "Ben", "Cat"][any(3)];
    const path = () => `a${any(3)}/b${any(3)}/n${any(3)}.md`;
    const desk = begin(t, part);
    const change = (on) => desk.commit(who(), [on], { [path()]: `turn ${any(3)}\n` });
    let main = desk.commit("Ann", [], { "a0/b0/n0.md": "turn 0\n" }, null);
    for (let n = 0; n < 12; n += 1) main = change(main);
    desk.push(main);
    const did = [];
    try {
      await desk.look();
      for (let round = 0; round < 9; round += 1) {
        const kind = any(9);
        did.push(kind);
        const far = Number(desk.git("rev-list", "--count", "--first-parent", main));
        const back = `${main}~${1 + any(Math.min(far - 1, 14))}`;
        if (kind < 3) for (let n = any(4); n >= 0; n -= 1) main = change(main);
        else if (kind === 3) main = desk.commit(who(), [main], {}, back);
        else if (kind < 7) {
          let branch = back;
          for (let n = any(3); n >= 0; n -= 1) branch = change(branch);
          for (let n = any(3); n > 0; n -= 1) main = change(main);
          const both = any(4) ? [main, branch] : [branch, main];
          // Taken together as Git does it when it can, and otherwise as one of the two was.
          let like = both[any(2)];
          try { like = desk.git("merge-tree", "--write-tree", ...both); } catch {}
          main = run(desk.git("rev-parse", "--absolute-git-dir"), who(), "", "commit-tree", desk.git("rev-parse", `${like}^{tree}`), "-p", both[0], "-p", both[1], "-m", "Merge");
        } else if (kind === 7) main = change(`${main}~1`);
        else { await desk.save(path(), `turn ${any(3)}\n`); main = desk.git("rev-parse", "main"); continue; }
        desk.push(main);
        if (any(2)) desk.git("repack", "-qab");
        const { names, right, whole } = await desk.look();
        if (whole) for (const [one, name] of Object.entries(names)) assert.equal(name, right[one] ?? name);
        else assert.deepEqual(names, right);
      }
    } catch (error) {
      error.message = `seed ${seed}, after ${did.join("")}: ${error.message}`;
      throw error;
    }
  }
});
