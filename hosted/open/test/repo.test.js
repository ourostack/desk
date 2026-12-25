// A desk's repository by itself, against real Git and what `git log` says, with each download counted.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openRepo } from "../src/repo.js";

let clock = 1_798_000_000;
const run = (at, who, input, ...command) => execFileSync("git", ["-C", at, "-c", `user.name=${who}`, "-c", "user.email=x@example.com", "-c", "gc.auto=0", ...command], { input, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_DATE: `${(clock += 1)} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` } }).toString().trim();

// GitHub, as far as a download or a push goes.
const taken = [];
const { fetch } = globalThis;
test.beforeEach(() => { globalThis.fetch = answer; });
test.afterEach(() => { globalThis.fetch = fetch; });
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
/** Cloudflare's SQL, on Node's. */
function sql() {
  const db = new DatabaseSync(":memory:");
  return { exec(query, ...values) {
    const one = db.prepare(query);
    const rows = /^\s*SELECT/.test(query) ? one.all(...values).map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, value instanceof Uint8Array ? value.slice().buffer : value]))) : (one.run(...values), []);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } };
}

/** An empty repository on GitHub, and a desk that is in it, held in part or whole. */
function begin(t, part) {
  const hub = mkdtempSync(join(tmpdir(), "desk-repo-"));
  t.after(() => rmSync(hub, { recursive: true, force: true }));
  mkdirSync(hub, { recursive: true });
  run(hub, "x", "", "init", "-q", "--bare", "-b", "main");
  const git = (...command) => run(hub, "x", "", ...command);
  const remote = { url: `http://hub${hub}`, authorization: "", part: part ? "1" : null };
  const repo = openRepo(sql(), async () => (part ? remote : null));
  let sent = null;
  return {
    git, remote, repo,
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
      const real = Object.fromEntries(git("ls-tree", "-r", head).split("\n").filter(Boolean).map((line) => /^\d+ blob (\w+)\t(.*)$/.exec(line).slice(1).reverse()));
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
