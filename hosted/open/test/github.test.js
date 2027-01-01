import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import isomorphic from "isomorphic-git";
import { browser, connect, person, startService } from "./service.js";

let service;
before(async () => { service = await startService({ entry: "test/alarm-worker.js" }); });
beforeEach(() => service.renew());
after(() => service?.close());

const git = (at, ...command) => execFileSync("git", ["-C", at, "-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...command], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
/** A browser on `who`'s account page. */
async function open(who) {
  const web = browser(service);
  service.ouro.person = who;
  return { web, page: await web.visit(`${service.url}/account`) };
}
/** Back from GitHub with `name` chosen, up to the question whether to move. */
async function choose(web, name) {
  const page = await web.visit(`${service.url}/github`);
  return page.html.includes(`Use ${name}`) ? web.press(page, `Use ${name}`) : page;
}
async function moved(name, notes = [{ title: "Spare key", text: "With Jo." }], unused = 0) {
  const who = person();
  const desk = await connect(service, who);
  for (const note of notes) assert.ok(!(await desk.save(note)).isError);
  const repository = service.github.make(name);
  const { web } = await open(who);
  // The days since Claude last opened it.
  if (unused) await service.rows(`UPDATE accounts SET last = '${new Date(Date.now() - unused * 86_400_000).toISOString().slice(0, 10)}'`);
  const done = await web.press(await choose(web, name), "Move it");
  assert.match(done.html, /Your desk is on GitHub now/);
  return { who, desk, repository, web, page: done };
}
/** Changes the repository the way someone would from their computer. */
function edit(t, { at }, change, ...push) {
  const copy = mkdtempSync(join(tmpdir(), "desk-hub-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  execFileSync("git", ["clone", "-q", at, copy], { stdio: "ignore" });
  change(copy);
  git(copy, "push", "-q", ...push, "origin", "main");
}
const add = (path, text) => (copy) => { mkdirSync(dirname(join(copy, path)), { recursive: true }); writeFileSync(join(copy, path), text); git(copy, "add", "."); git(copy, "commit", "-qm", "From my computer"); };
const minuteLater = () => new Promise((resolve) => setTimeout(resolve, 61_000));

test("a desk moves to its owner's GitHub with all its history, and Claude saves there from then on", async (t) => {
  const who = person();
  const sam = await connect(service, who);
  const first = await sam.save({ title: "Trip", text: "Lisbon in May." });
  await sam.save({ note: first.note, version: first.version, text: "Lisbon in June." });
  const { web, page } = await open(who);
  const how = await web.press(page, "Move to GitHub");
  assert.match(how.html, /href="\/account">Go back/);
  assert.match(how.html, /Make a new repository[\s\S]*Only select repositories/);
  assert.match((await web.visit(`${service.url}/github`)).html, /can't open a private repository of yours yet/);

  const repository = service.github.make("sam/my-desk");
  const asked = await choose(web, "sam/my-desk");
  assert.match(asked.html, /Whoever can open that repository can read your desk/);
  assert.throws(() => git(repository.at, "rev-parse", "main"), "nothing moves before they say so");
  const done = await web.press(asked, "Move it");
  assert.match(done.html, /Your desk is on GitHub now[\s\S]*sam\/my-desk/);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 2);
  assert.equal(git(repository.at, "fsck", "--full"), "");
  assert.match(git(repository.at, "show", `main~1:notes/${first.note}.md`), /Lisbon in May/);
  assert.deepEqual(service.github.state.asked.at(-1), { repository_ids: [repository.id], permissions: { contents: "write" } }, "the key opens that repository alone");

  const later = await sam.save({ title: "Boat", text: "The 9 o'clock one." });
  assert.ok(!later.isError, later.text);
  assert.match(git(repository.at, "show", `main:notes/${later.note}.md`), /9 o'clock/);
  assert.match((await web.press(asked, "Move it")).html, /Your desk is on GitHub now/, "pressing twice does no harm");

  // From their computer: a new note, and a change to one Claude has read.
  edit(t, repository, (copy) => { add("notes/2026-12/shoes.md", "# Shoes\n\nSize 43.\n")(copy); add(`notes/${later.note}.md`, "# Boat\n\nThe 10 o'clock one.\n")(copy); add("photo.txt", "not a note")(copy); });
  const stale = await sam.save({ note: later.note, version: later.version, text: "The 11 o'clock one." });
  assert.ok(stale.isError && /10 o'clock/.test(stale.text), stale.text);
  assert.match((await sam.search({ words: "shoes" })).text, /Size 43/);
  const changed = await sam.save({ note: later.note, version: stale.version, text: "The 11 o'clock one." });
  assert.ok(!changed.isError, changed.text);
  assert.equal(git(repository.at, "show", "main:photo.txt"), "not a note", "what isn't a note stays");
});

test("a moved desk takes in what changed on GitHub with nobody asking", async (t) => {
  const { desk, repository } = await moved("sam/quiet", undefined, 20);
  edit(t, repository, add("notes/shoes.md", "# Shoes\n\nSize 43.\n"));
  await service.tick();
  service.github.state.down = true;
  assert.match((await desk.search({ words: "shoes" })).text, /Size 43/);
});

test("a repository with something else in it, a public one, and someone else's are never used", async (t) => {
  const who = person();
  await (await connect(service, who)).save({ title: "Spare key", text: "With Jo." });
  const { web } = await open(who);
  const full = service.github.make("sam/website");
  const seed = mkdtempSync(join(tmpdir(), "desk-hub-"));
  t.after(() => rmSync(seed, { recursive: true, force: true }));
  git(seed, "init", "-q", "-b", "main");
  add("index.html", "hello")(seed);
  git(seed, "push", "-q", full.at, "main");
  service.github.make("sam/open", { private: false });
  service.github.make("work/readonly", { permissions: { push: false } });
  const none = await choose(web, "sam/website");
  assert.match(none.html, /sam\/website isn&#39;t empty|sam\/website isn't empty|None of the repositories/);
  assert.ok(!/Use sam\/open|Use work\/readonly|Use sam\/website/.test(none.html));

  // It stops being empty while they are asked.
  const soon = service.github.make("sam/soon");
  const asked = await choose(web, "sam/soon");
  git(seed, "push", "-q", soon.at, "main");
  const late = await web.press(asked, "Move it");
  assert.match(late.html, /Nothing moved[\s\S]*isn't empty any more/);
  assert.equal(git(soon.at, "log", "--format=%s", "main"), "From my computer");
  assert.match((await web.visit(`${service.url}/account`)).html, /Move to GitHub/);
});

test("someone else signing in can't move the desk, and an altered question moves nothing", async () => {
  const who = person();
  await (await connect(service, who)).save({ title: "Spare key", text: "With Jo." });
  const { web } = await open(who);
  const repository = service.github.make("sam/theirs");
  const page = await web.visit(`${service.url}/github`);
  service.ouro.person = person();
  assert.match((await web.press(page, "Use sam/theirs")).html, /That doesn&#39;t open this desk/);
  service.ouro.person = who;
  const asked = await choose(web, "sam/theirs");
  const altered = await web.press({ ...asked, html: asked.html.replace(`&quot;id&quot;:${repository.id}`, `&quot;id&quot;:${repository.id - 1}`) }, "Move it");
  assert.match(altered.html, /That took a while/);
  assert.throws(() => git(repository.at, "rev-parse", "main"));
});

test("when GitHub can't be reached notes are still found and wait here, and the desk can come back", async () => {
  const { desk, web, repository } = await moved("sam/away");
  repository.installation = 0;
  // The key it has is good for up to an hour, so this is what it meets after that.
  await service.stop();
  await service.start();
  const late = await desk.save({ title: "Boat", text: "Nine." });
  assert.ok(late.isError && /GitHub repository didn't take it[\s\S]*\/account/.test(late.text), late.text);
  assert.match((await desk.search({ words: "boat" })).text, /Nine\.[\s\S]*isn't safely saved yet/);
  const page = await web.visit(`${service.url}/account`);
  assert.match(page.html, /Desk can't save there right now/);

  // Chosen again: the waiting note goes there.
  repository.installation = 8;
  assert.match((await web.press(page, "Choose it again")).html, /Give Desk by Ouro [\s\S]*sam\/away[\s\S]*href="\/account">Go back/);
  const back = await web.press(await choose(web, "sam/away"), "Use it");
  assert.match(back.html, /Your desk is on GitHub now/);
  assert.ok(!/can't save there/.test(back.html));
  assert.ok(!(await desk.save({ title: "Shoes", text: "43." })).isError);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 3);

  repository.installation = 0;
  await service.stop();
  await service.start();
  const ours = await web.press(await web.visit(`${service.url}/account`), "Keep it with us again");
  assert.match(ours.html, /We keep your desk again[\s\S]*Check that before you delete that repository/);
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.match((await desk.search({ words: "boat" })).text, /Nine/);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 3, "GitHub keeps what it had");
});

/** An old page still offers a move, but GitHub now allows only reads. */
async function staleMove(web, page, repository) {
  const { github } = service;
  const { answer } = github;
  const permissions = [];
  github.answer = (request, url, body, json, response) => {
    if (url.pathname.endsWith("/access_tokens") && JSON.parse(body).repository_ids.includes(repository.id)) {
      const { contents } = JSON.parse(body).permissions;
      permissions.push(contents);
      if (contents !== "read") return json({}, 403);
    }
    return answer(request, url, body, json, response);
  };
  try {
    const result = await web.press(page, "Keep it with us again");
    assert.deepEqual(permissions, ["read"]);
    assert.doesNotMatch(result.html, /can't reach|Choose it on GitHub/);
    return result;
  } finally {
    github.answer = answer;
  }
}

test("a desk too big to be with us stays on GitHub, and a smaller one can come back and go there again", { timeout: 200_000 }, async (t) => {
  const { desk, web, page, repository } = await moved("sam/outgrown");
  const grow = (name, millions) => edit(t, repository, (copy) => { mkdirSync(join(copy, name)); for (let n = 0; n < millions; n += 2) writeFileSync(join(copy, name, `${n}.bin`), randomBytes(2_000_000)); add(`${name}.md`, `# ${name}\n`)(copy); });
  const saves = async (title) => { const { text } = await desk.save({ title, text: "Aardwolf." }); assert.match(text, /^Saved\./, title); };
  grow("photos", 28);
  assert.match((await web.press(page, "Keep it with us again")).html, /We keep your desk again/);
  await saves("With us");
  await service.stop();
  service.damage("Aardwolf", (db) => { for (let n = 0; n < 20; n += 1) db.prepare("INSERT INTO files VALUES ('/full', ?, '', ?)").run(n, randomBytes(1_900_000)); });
  await service.start();
  const full = await desk.save({ title: "One more", text: "Aardwolf." });
  assert.ok(full.isError && full.text.startsWith("Nothing was saved, because their desk is full.") && full.text.includes(`an empty repository of their own on GitHub. They do that themselves: ${service.url}/account`), full.text);
  const there = await web.press(await choose(web, "sam/outgrown"), "Move it");
  assert.match(there.html, /Your desk is on GitHub now/);
  await saves("There again");

  grow("films", 14);
  // A page they opened before it had grown still offers it.
  const stays = await staleMove(web, page, repository);
  assert.match(stays.html, /Nothing moved[\s\S]*too big for us to hold all of it[\s\S]*can still read its repository/);
  await saves("Still there");
  const { html: account } = await web.visit(`${service.url}/account`);
  assert.match(account, /grown too big to be kept with us alone/);
  assert.doesNotMatch(account, /Keep it with us again/);
  assert.match(git(repository.at, "log", "-1", "--format=%s", "main"), /still-there/);
  assert.match((await web.visit(`${service.url}/account`)).html, /On your GitHub/);

  // Out of reach, it can't be said to be safe there.
  repository.installation = 0;
  await service.stop();
  await service.start();
  const away = await web.press(page, "Keep it with us again");
  assert.match(away.html, /Nothing moved[\s\S]*can't reach its repository right now[\s\S]*new ones wait here[\s\S]*a new, empty one[\s\S]*Choose it on GitHub/);
  assert.doesNotMatch(away.html, /Everything is safe/);
  assert.match((await desk.search({ words: "aardwolf" })).text, /Still there/);
});

test("a lost desk comes back from GitHub, and changes there turn up within a minute", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await moved("sam/lost", [{ title: "Spare key", text: "Under the blue pot." }]);
  await service.stop();
  service.damage("blue pot", (db) => { for (const table of ["files", "facts", "notes", "again"]) db.exec(`DELETE FROM ${table}`); db.exec("INSERT INTO words (words) VALUES ('delete-all')"); });
  await service.start();
  assert.match((await desk.search({ words: "key" })).text, /blue pot/);
  // Its owner took a commit back there, and wrote another.
  edit(t, repository, (copy) => { git(copy, "checkout", "-q", "--orphan", "again"); git(copy, "branch", "-M", "main"); add(git(copy, "ls-files", "*spare-key.md"), "# Spare key\n\nWith Jo now.\n")(copy); }, "--force");
  await minuteLater();
  const found = await desk.search({ words: "key" });
  assert.match(found.text, /With Jo now/);
  assert.ok(!/blue pot/.test(found.text));
});

async function onGitHub(t, name, seed, options) {
  const desk = await connect(service, person());
  const [{ id }] = await service.rows("SELECT id FROM accounts ORDER BY rowid DESC LIMIT 1");
  const repository = service.github.make(name, options);
  if (seed) edit(t, repository, seed);
  await service.rows(`UPDATE accounts SET github = '${JSON.stringify({ installation: repository.installation, id: repository.id, name })}' WHERE id = '${id}'`);
  t.after(() => (service.github.state.down = false));
  return {
    desk, repository,
    show: (file) => git(repository.at, "show", `main:${file}`),
    inspect: (change) => service.stores((db) => {
      if (db.prepare("SELECT value FROM facts WHERE name = 'name'").get()?.value !== id) return false;
      change(db);
      return true;
    }),
    async alarms(times) {
      for (let i = 0; i < times; i++) assert.equal((await fetch(`${service.url}/__alarm/${id}`)).status, 204);
    },
  };
}

for (const copy of ["exact", "wrong", "newer", "absent", "forgotten", "racing", "empty"]) test(`an unsent save loses its Git object (${copy})`, async (t) => {
  const { desk, repository, show, inspect, alarms } = await onGitHub(t, `sam/lost-${copy}`, copy === "empty" ? null : add("a.md", "# A\n\nanteater\n"), copy === "absent" ? BIG : {});
  assert.match((await desk.search({ words: "anteater" })).text, copy === "empty" ? /empty/ : /# A/);
  service.github.state.down = true;
  assert.match((await desk.save({ title: "W", text: "tapir" })).text, /isn't safely saved yet/);
  const { note, version } = await desk.search({ words: "tapir" });
  const path = `notes/${note}.md`;
  const append = copy === "newer" || copy === "racing";
  if (append) assert.match((await desk.save({ note, add: "okapi" })).text, /isn't safely saved yet/);
  if (copy === "forgotten") assert.match((await desk.save({ note, version, forget: true })).text, /still being removed/);
  assert.match((await desk.save({ title: "Next", text: "ibex" })).text, /isn't safely saved yet/);
  service.github.state.down = false;
  await service.stop();
  const { oid } = await isomorphic.hashBlob({ object: Buffer.from("# W\n\ntapir\n") });
  let lost;
  inspect((db) => {
    lost = db.prepare("DELETE FROM files WHERE path = ? RETURNING *").get(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
    assert.ok(lost);
    if (copy === "wrong") db.prepare("UPDATE notes SET body = 'wrong text' WHERE name = ?").run(path);
    if (copy === "absent" || copy === "empty") db.prepare("DELETE FROM notes WHERE name = ?").run(path);
  });
  const theirs = (dir) => {
    mkdirSync(join(dir, "notes", note.split("/")[0]), { recursive: true });
    add(path, "# Theirs\n\npanda\n")(dir);
  };
  // On a desk held in part, the missing save alone must start recovery, even if GitHub hasn't moved on.
  if (copy !== "absent" && copy !== "empty") edit(t, repository, (dir) => {
    add("b.md", "# B\n\njerboa\n")(dir);
    if (copy === "newer") theirs(dir);
  });
  if (copy === "racing") {
    service.github.state.meanwhile = [() => edit(t, repository, theirs)];
    t.after(() => (service.github.state.meanwhile = []));
  }
  await service.start();
  await alarms(4);
  assert.equal(show(path.replace(/\/w\.md$/, "/next.md")), "# Next\n\nibex");
  const { text } = await desk.search({ words: copy === "empty" ? "ibex" : copy === "absent" ? "anteater" : "jerboa" });
  assert.match(text, copy === "empty" ? /# Next/ : copy === "absent" ? /# A/ : /# B/);
  const later = await desk.save({ title: "Later", text: "alpaca" });
  assert.equal(later.isError, false, later.text);
  assert.equal(show(`notes/${later.note}.md`), "# Later\n\nalpaca");
  if (copy === "exact") {
    assert.equal(git(repository.at, "rev-parse", `main:${path}`), oid);
    assert.doesNotMatch(text, /isn't safely saved|couldn't send/);
  } else {
    assert.ok(text.includes(note) && text.includes(oid.slice(0, 12)), text);
    if (!append) assert.throws(() => show(path));
    else {
      assert.equal(show(path), "# Theirs\n\npanda");
      assert.equal(show(path.replace(/\.md$/, "-2.md")), "# W\n\ntapir\n\nokapi");
    }
    await service.stop();
    inspect((db) => assert.deepEqual(db.prepare("SELECT path FROM changes WHERE sent = 0").all().map((row) => row.path), [path]));
    await service.start();
    assert.ok((await desk.search({ words: "alpaca" })).text.includes(note));
    if (copy === "wrong" || copy === "forgotten") {
      await service.stop();
      inspect((db) => {
        db.prepare("INSERT INTO files (path, part, folder, data) VALUES (?, ?, ?, ?)").run(lost.path, lost.part, lost.folder, lost.data);
        // A previous interrupted download makes this one replace the entire local object store.
        db.exec("INSERT OR REPLACE INTO facts VALUES ('taking', '1')");
      });
      await service.start();
      await alarms(2);
      if (copy === "forgotten") {
        edit(t, repository, add("c.md", "civet\n"));
        assert.equal((await desk.save({ title: "More", text: "elk" })).isError, false);
        assert.doesNotMatch(git(repository.at, "ls-tree", "-r", "--name-only", "main"), /\/w(-\d+)?\.md/);
        assert.match((await desk.search({ note })).text, /no note called/);
      } else {
        assert.equal(git(repository.at, "rev-parse", `main:${path}`), oid);
        assert.equal(git(repository.at, "rev-list", "--count", "main", "--", path), "1");
        assert.doesNotMatch((await desk.search({ words: "alpaca" })).text, /couldn't send/);
      }
    }
  }
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
});

for (const action of ["forget", "replace", "reuse", "append", "twice", "conflict"]) test(`forgetting a note after a lost edit (${action})`, async (t) => {
  const { desk, repository, show, inspect, alarms } = await onGitHub(t, `sam/forget-${action}`, (dir) => {
    mkdirSync(join(dir, "t"));
    add("t/a.md", "# A\n\nanteater\n")(dir);
  });
  const { note, version } = await desk.search({ words: "anteater" });
  const forget = async () => assert.match((await desk.save({ note, version: (await desk.search({ note })).version, forget: true })).text, /still being removed/);
  const recreate = async (text) => assert.match((await desk.save({ folder: "t", title: "A", text })).text, /isn't safely saved yet/);
  const append = ["append", "twice", "conflict"].includes(action);
  service.github.state.down = true;
  assert.match((await desk.save({ note, text: "tapir", version })).text, /isn't safely saved yet/);
  if (append) assert.match((await desk.save({ note, add: "badger" })).text, /isn't safely saved yet/);
  await forget();
  if (action === "reuse" || append) await recreate("gazelle");
  if (action === "twice") {
    await forget();
    await recreate("dugong");
  }
  service.github.state.down = false;
  if (action === "replace" || action === "conflict") edit(t, repository, add(note, "replacement\n"));
  const { oid } = await isomorphic.hashBlob({ object: Buffer.from("# A\n\ntapir\n") });
  await service.stop();
  inspect((db) => assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`).changes, 1));
  await service.start();
  await alarms(2);
  if (action === "replace" || action === "conflict") assert.equal(show(note), "replacement");
  if (action === "reuse" || append) {
    const kept = action === "conflict" ? "t/a-2.md" : note;
    assert.equal(git(repository.at, "ls-tree", "-r", "--name-only", "main"), action === "conflict" ? "t/a-2.md\nt/a.md" : "t/a.md");
    assert.equal(show(kept), action === "twice" ? "# A\n\ndugong" : "# A\n\ngazelle");
    assert.doesNotMatch((await desk.search({ note: kept })).text, /anteater|tapir|badger/);
  } else if (action === "forget") {
    assert.equal(git(repository.at, "ls-tree", "--name-only", "main"), "");
    assert.doesNotMatch((await desk.search({ note })).text, /anteater/);
  }
});

for (const scenario of ["repeated", "identical", "both"]) test(`replaying a conflict follows the note's own edits (${scenario})`, async (t) => {
  const { desk, repository, show, inspect, alarms } = await onGitHub(t, `sam/lineage-${scenario}`, (dir) => {
    mkdirSync(join(dir, "t"));
    add("t/a.md", "# A\n\nanteater\n")(dir);
  });
  const { note } = await desk.search({ words: "anteater" });
  const write = async (args) => assert.match((await desk.save(args)).text, /isn't safely saved yet|still being removed/);
  const editNote = async (args) => write({ note, version: (await desk.search({ note })).version, ...args });
  const repeat = scenario !== "identical";
  const identical = scenario !== "repeated";
  service.github.state.down = true;
  await editNote({ text: "tapir" });
  await write({ note, add: "badger" });
  await editNote({ forget: true });
  await write({ folder: "t", title: "A", text: "gazelle" });
  if (repeat) {
    await editNote({ text: "tapir" });
    await editNote({ forget: true });
    await write({ folder: "t", title: "A", text: "dugong" });
  }
  service.github.state.down = false;
  edit(t, repository, (dir) => {
    if (identical) writeFileSync(join(dir, "t/b.md"), "# A\n\ntapir\n\nbadger\n");
    add(note, "theirs\n")(dir);
  });
  const upstream = git(repository.at, "rev-parse", "main");
  const { oid } = await isomorphic.hashBlob({ object: Buffer.from("# A\n\ntapir\n") });
  await service.stop();
  inspect((db) => assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`).changes, 1));
  await service.start();
  await alarms(3);
  assert.equal(show(note), "theirs");
  assert.equal(show("t/a-2.md"), repeat ? "# A\n\ndugong" : "# A\n\ngazelle");
  assert.equal(git(repository.at, "diff", "--name-only", upstream, "main"), "t/a-2.md");
  if (identical) assert.equal(git(repository.at, "log", "--format=%H", `${upstream}..main`, "--", "t/b.md"), "");
  if (repeat) assert.match((await desk.search({ words: "gazelle" })).text, /No note has/);
});

test("a recovered append stays a whole note if its new name is taken before the push", async (t) => {
  const { desk, repository, show, inspect, alarms } = await onGitHub(t, "sam/append-twice", add("a.md", "# A\n\nanteater\n"));
  const { note } = await desk.search({ words: "anteater" });
  service.github.state.down = true;
  assert.match((await desk.save({ note, add: "tapir" })).text, /isn't safely saved yet/);
  service.github.state.down = false;
  const { oid } = await isomorphic.hashBlob({ object: Buffer.from("# A\n\nanteater\n\ntapir\n") });
  let lost;
  await service.stop();
  inspect((db) => {
    lost = db.prepare("DELETE FROM files WHERE path = ? RETURNING *").get(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
    db.prepare("DELETE FROM notes WHERE name = ?").run(note);
  });
  edit(t, repository, add("a.md", "first replacement\n"));
  await service.start();
  await alarms(1);
  await service.stop();
  inspect((db) => db.prepare("INSERT INTO files (path, part, folder, data) VALUES (?, ?, ?, ?)").run(lost.path, lost.part, lost.folder, lost.data));
  service.github.state.meanwhile = [() => edit(t, repository, add("a-2.md", "second replacement\n"))];
  t.after(() => (service.github.state.meanwhile = []));
  await service.start();
  await alarms(2);
  assert.equal(show("a.md"), "first replacement");
  assert.equal(show("a-2.md"), "second replacement");
  assert.equal(git(repository.at, "rev-parse", "main:a-2-2.md"), oid);
});

for (const start of ["nothing", "the last note"]) test(`someone starts again from ${start} on GitHub before an emptied repository is filled, and both sides end up there`, async (t) => {
  const { desk, repository, show, alarms } = await onGitHub(t, `sam/refill-${start.replaceAll(" ", "-")}`, (dir) => {
    add("a.md", "anteater\n")(dir);
    add("b.md", "badger\n")(dir);
  });
  assert.match((await desk.search({ words: "badger" })).text, /badger/);
  const [last, first] = git(repository.at, "rev-list", "main").split("\n");
  git(repository.at, "update-ref", "-d", "refs/heads/main");
  const { state } = service.github;
  state.down = true;
  await desk.save({ title: "Waits", text: "ibex" });
  state.down = false;
  // Its first push shows the desk that the repository is empty. Somebody else gets there before its second.
  const theirs = start === "nothing" ? git(repository.at, "commit-tree", git(repository.at, "rev-parse", `${first}^{tree}`), "-m", "Begin again") : first;
  state.meanwhile = [() => {}, () => {
    git(repository.at, "update-ref", "refs/heads/main", theirs);
    edit(t, repository, add("c.md", "civet\n"));
  }];
  t.after(() => (state.meanwhile = []));
  await alarms(4);
  const { note, text } = await desk.search({ words: "ibex" });
  assert.doesNotMatch(text, /isn't safely saved/);
  assert.equal(show(`notes/${note}.md`), "# Waits\n\nibex");
  assert.deepEqual(["a.md", "b.md", "c.md"].map(show), ["anteater", "badger", "civet"]);
  assert.equal(git(repository.at, "ls-tree", "-r", "--name-only", "main").split("\n").length, 4);
  assert.match((await desk.search({ words: "civet" })).text, /civet/);
  if (start !== "nothing") assert.equal(git(repository.at, "log", "--format=%an", "main", "--", "b.md"), git(repository.at, "log", "-1", "--format=%an", last), "it keeps who made each change");
});

for (const at of ["there", "as a new note"]) test(`a lost edit that is saved again ${at} isn't called lost any more, nor made twice`, async (t) => {
  const { desk, repository, inspect, alarms } = await onGitHub(t, `sam/again-${at.replaceAll(" ", "-")}`, add("a.md", "# A\n\nanteater\n"));
  const { version } = await desk.search({ note: "a.md" });
  service.github.state.down = true;
  assert.match((await desk.save({ note: "a.md", text: "tapir", version })).text, /isn't safely saved yet/);
  service.github.state.down = false;
  await service.stop();
  const { oid } = await isomorphic.hashBlob({ object: Buffer.from("# A\n\ntapir\n") });
  inspect((db) => {
    assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`).changes, 1);
    db.prepare("UPDATE notes SET body = 'wrong text' WHERE name = 'a.md'").run();
  });
  await service.start();
  await alarms(2);
  assert.match((await desk.search({ words: "anteater" })).text, /couldn't send a\.md/);
  const now = await desk.search({ note: "a.md" });
  const again = await desk.save(at === "there" ? { note: "a.md", text: "tapir", version: now.version } : { title: "A", text: "tapir" });
  assert.match(again.text, /^Saved/);
  await alarms(2);
  assert.doesNotMatch((await desk.search({ words: "tapir" })).text, /couldn't send/);
  assert.equal(git(repository.at, "grep", "-l", "tapir", "main", "--", "*.md").split("\n").length, 1);
});

test("an interrupted refill resumes from its first batch without losing the rest of the original history", async (t) => {
  const { desk, repository, show, alarms } = await onGitHub(t, "sam/refill", (dir) => {
    add("a.md", "anteater\n")(dir);
    for (let i = 2; i <= 23; i++) add("other.txt", `keep ${i}\n`)(dir);
  });
  assert.match((await desk.search({ words: "anteater" })).text, /anteater/);
  const original = git(repository.at, "rev-parse", "main");
  git(repository.at, "update-ref", "-d", "refs/heads/main");
  const { github } = service;
  const { answer } = github;
  t.after(() => (github.answer = answer));
  let sent = 0;
  github.answer = (request, url, body, json, response) => url.pathname.endsWith("/git-receive-pack") && ++sent > 1 ? json({}, 503) : answer(request, url, body, json, response);
  assert.match((await desk.save({ title: "Next", text: "ibex" })).text, /isn't safely saved yet/);
  assert.equal(git(repository.at, "rev-list", "--count", "main"), "20");
  github.answer = answer;
  await service.stop();
  await service.start();
  const { note } = await desk.search({ words: "ibex" });
  await alarms(2);
  assert.equal(git(repository.at, "rev-parse", "main^"), original);
  assert.equal(show("other.txt"), "keep 23");
  assert.equal(show(`notes/${note}.md`), "# Next\n\nibex");
});

for (const racing of [false, true]) test(`a deletion on GitHub ${racing ? "during the push" : "before recovery"} stays deleted after a held edit is found`, async (t) => {
  const { desk, repository, inspect, alarms } = await onGitHub(t, `sam/removed-${racing}`, add("a.md", "# A\n\nanteater\n"));
  const { note, version } = await desk.search({ words: "anteater" });
  service.github.state.down = true;
  assert.match((await desk.save({ note, version, text: "tapir" })).text, /isn't safely saved yet/);
  service.github.state.down = false;
  const { oid } = await isomorphic.hashBlob({ object: Buffer.from("# A\n\ntapir\n") });
  let lost;
  await service.stop();
  inspect((db) => {
    lost = db.prepare("DELETE FROM files WHERE path = ? RETURNING *").get(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
    db.prepare("DELETE FROM notes WHERE name = ?").run(note);
  });
  await service.start();
  await alarms(1);
  assert.match((await desk.search({ note })).text, /anteater/);
  const remove = () => edit(t, repository, (dir) => { git(dir, "rm", "a.md"); add("b.md", "# B\n\njerboa\n")(dir); });
  if (racing) {
    service.github.state.meanwhile = [remove];
    t.after(() => (service.github.state.meanwhile = []));
  } else remove();
  await service.stop();
  inspect((db) => db.prepare("INSERT INTO files (path, part, folder, data) VALUES (?, ?, ?, ?)").run(lost.path, lost.part, lost.folder, lost.data));
  await service.start();
  await alarms(2);
  assert.equal(git(repository.at, "ls-tree", "-r", "--name-only", "main"), "b.md");
  assert.match((await desk.search({ words: "jerboa" })).text, /# B/);
  assert.equal((await desk.save({ title: "After", text: "ibex" })).isError, false);
  assert.throws(() => git(repository.at, "show", "main:a.md"));
});

for (const start of ["empty", "whole", "part"]) test(`a push with a lost answer repairs search even when its commit hasn't changed (${start})`, async (t) => {
  const { desk, repository, inspect, alarms } = await onGitHub(t, `sam/ack-${start}`, start === "empty" ? null : add("a.md", "# A\n"), start === "part" ? BIG : {});
  const { github } = service;
  const { answer } = github;
  t.after(() => (github.answer = answer));
  github.answer = async (request, url, body, json, response) => {
    if (!url.pathname.endsWith("/git-receive-pack")) return answer(request, url, body, json, response);
    await new Promise((end) => answer(request, url, body, json, { writeHead: () => ({ end }) }));
    json({}, 503);
  };
  assert.match((await desk.save({ title: "W", text: "tapir" })).text, /isn't safely saved yet/);
  github.answer = answer;
  const head = git(repository.at, "rev-parse", "main");
  const path = git(repository.at, "diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "main");
  const oid = git(repository.at, "rev-parse", `main:${path}`);
  await service.stop();
  inspect((db) => {
    db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
    db.prepare(start === "part" ? "DELETE FROM notes WHERE name = ?" : "UPDATE notes SET body = 'wrong' WHERE name = ?").run(path);
  });
  await service.start();
  await alarms(2);
  const { text } = await desk.search({ words: "tapir" });
  assert.match(text, /# W\n\ntapir/);
  assert.doesNotMatch(text, /couldn't send|isn't safely saved/);
  assert.equal(git(repository.at, "rev-parse", "main"), head);
});

test("a missing folder from GitHub is fetched again before sending the saves made on it", async (t) => {
  const { desk, repository, show, inspect, alarms } = await onGitHub(t, "sam/lost-folder", (dir) => {
    for (const folder of ["t", "u"]) mkdirSync(join(dir, folder));
    writeFileSync(join(dir, "t/a.md"), "# A\n\nmole\n");
    writeFileSync(join(dir, "t/b.md"), "# B\n\nbat\n");
    add("u/c.md", "# C\n\nseal\n")(dir);
  });
  assert.match((await desk.search({ words: "mole" })).text, /t\/a\.md/);
  const tree = git(repository.at, "rev-parse", "main:t");
  const path = `/git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`;
  service.github.state.down = true;
  for (const [note, add] of [["t/a.md", "tapir"], ["u/c.md", "ibex"]]) assert.match((await desk.save({ note, add })).text, /isn't safely saved yet/);
  service.github.state.down = false;
  await service.stop();
  inspect((db) => assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(path).changes, 1));
  await service.start();
  await alarms(6);
  assert.equal(show("t/a.md"), "# A\n\nmole\n\ntapir");
  assert.equal(show("t/b.md"), "# B\n\nbat");
  assert.equal(show("u/c.md"), "# C\n\nseal\n\nibex");
  const later = await desk.save({ title: "Later", text: "alpaca" });
  assert.equal(show(`notes/${later.note}.md`), "# Later\n\nalpaca");
  assert.equal(git(repository.at, "rev-list", "--count", "main"), "4");
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
  await service.stop();
  inspect((db) => {
    assert.ok(db.prepare("SELECT 1 FROM files WHERE path = ?").get(path));
    assert.equal(db.prepare("SELECT count(*) AS n FROM changes WHERE sent = 0").get().n, 0);
  });
  await service.start();
});

test("a download from GitHub that fails halfway loses nothing", async (t) => {
  const { desk, repository, web, page } = await moved("sam/halfway", [{ title: "Teapot", text: "Under the zebra shelf." }]);
  edit(t, repository, add("notes/shoes.md", "# Shoes\n\nSize 43.\n"));
  service.github.state.halfway = true;
  t.after(() => (service.github.state.halfway = false));
  const late = await desk.save({ title: "Boat", text: "Nine o'clock ferry." });
  assert.ok(late.isError && /isn't safely saved yet/.test(late.text), late.text);
  assert.match((await desk.search({ words: "ferry" })).text, /Nine o'clock/);
  // Back with us while the download still fails: everything the desk had is in our repository, and the page doesn't call the one on GitHub spare.
  const ours = await web.press(page, "Keep it with us again");
  assert.match(ours.html, /anything changed only there isn't here/);
  await service.stop();
  service.damage("zebra", (db) => { for (const table of ["files", "facts", "notes", "again"]) db.exec(`DELETE FROM ${table}`); db.exec("INSERT INTO words (words) VALUES ('delete-all')"); });
  await service.start();
  assert.match((await desk.search({ words: "zebra" })).text, /zebra shelf/);
  assert.match((await desk.search({ words: "ferry" })).text, /Nine o'clock/);
});

test("a change made elsewhere is all that is downloaded, and a save gets through while others keep changing things", async (t) => {
  const { desk, repository } = await moved("sam/busy", [{ title: "List", text: "- [ ] milk" }]);
  edit(t, repository, (copy) => { for (let n = 0; n < 40; n += 1) writeFileSync(join(copy, `${n}.md`), `# Page ${n}\n\n${randomBytes(3000).toString("hex")}\n`); add("40.md", "# Last\n")(copy); });
  const { note } = await desk.search({ words: "milk" });
  assert.ok(!(await desk.save({ note, add: "- [ ] eggs" })).isError);
  const { state } = service.github;
  assert.ok(state.taken.at(-1) > 100_000, "all forty pages came");
  state.taken = [];
  state.meanwhile = [1, 2, 3, 4, 5].map((n) => () => edit(t, repository, add(`theirs-${n}.md`, `# Theirs ${n}\n`)));
  const saved = await desk.save({ note, add: "- [ ] tea" });
  assert.ok(!saved.isError, saved.text);
  assert.equal(state.taken.length, 5);
  assert.ok(Math.max(...state.taken) < 5000, `${state.taken}`);
  assert.match(git(repository.at, "show", `main:notes/${note}.md`), /milk\n- \[ \] eggs\n- \[ \] tea$/);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((line) => line === "From my computer").length, 6);
  assert.match((await desk.search({ words: "theirs 5" })).text, /# Theirs 5/);
  assert.match((await desk.search({ note: "7.md" })).text, /# Page 7/);
  // Someone who worked from an older copy and pulled: Desk's commit is the second parent of theirs.
  state.taken = [];
  edit(t, repository, (copy) => { git(copy, "checkout", "-q", "-b", "mine", "main~3"); add("merged.md", "# Merged\n")(copy); git(copy, "merge", "-q", "--no-edit", "main"); git(copy, "branch", "-M", "mine", "main"); });
  assert.ok(!(await desk.save({ note, add: "- [ ] jam" })).isError);
  assert.equal(state.taken.length, 1);
  assert.ok(state.taken[0] < 5000, `${state.taken}`);
  const merged = (await desk.search({ words: "merged" })).text;
  assert.match(merged, /# Merged/);
  assert.match(merged, /^last changed: .* by Sam$/m);
  // A repository that can't send only a part sends all of it.
  state.wholeOnly = true;
  t.after(() => (state.wholeOnly = false));
  edit(t, repository, add("whole.md", "# Whole\n"));
  assert.ok(!(await desk.save({ note, add: "- [ ] rice" })).isError);
  assert.match((await desk.search({ words: "whole" })).text, /# Whole/);
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
});

test("each note says who changed it last, after hundreds of changes by several people", async (t) => {
  const { desk, repository } = await moved("sam/night");
  const paths = new Set();
  edit(t, repository, (copy) => {
    const commits = Array.from({ length: 300 }, (_, n) => {
      const [who, path] = [["Ann", "Ben", "Cat"][n % 3], `area-${n % 4}/task-${n % 7}/deep/note-${n % 5}.md`];
      paths.add(path);
      // The same few words come round again, so folders go back to what they were.
      const text = `# Note ${n % 5}\n\nturn ${n % 2}\n`;
      return `commit refs/heads/night\nauthor ${who} <a@example.com> ${1798000000 + n} +0000\ncommitter ${who} <a@example.com> ${1798000000 + n} +0000\ndata 4\nSave\n${n ? "" : "from refs/heads/main^0\n"}M 100644 inline ${path}\ndata ${text.length}\n${text}\n`;
    });
    execFileSync("git", ["-C", copy, "fast-import", "--quiet"], { input: commits.join("") });
    git(copy, "checkout", "-q", "-B", "main", "night");
  });
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  for (const path of [...paths].slice(0, 25)) {
    // What a commit left as it was isn't a change.
    const by = git(repository.at, "log", "-1", "--format=%an", "main", "--", path);
    assert.match((await desk.search({ note: path })).text, new RegExp(`^last changed: .* by ${by}$`, "m"), path);
  }
});

test("a note that changed again, by nobody knows who, doesn't keep the name from before", async (t) => {
  const { desk, repository } = await big(t, "sam/renamed", 60);
  assert.ok(!(await desk.save({ title: "Mark", text: "pangolin" })).isError);
  const path = "track-7/task-7/task.md";
  await service.stop();
  // It isn't in search yet, and Ben is known to have changed it.
  service.damage("pangolin", (db) => {
    db.prepare("DELETE FROM notes WHERE name = ?").run(path);
    db.prepare("INSERT OR REPLACE INTO due VALUES (?, ?)").run(path, "0".repeat(40));
    db.prepare("INSERT OR REPLACE INTO saved VALUES (?, 'Ben', 1798000000000)").run(path);
  });
  await service.start();
  edit(t, repository, (copy) => {
    // The history from before is gone, and only the last commit comes, which isn't the one that changed it.
    git(copy, "checkout", "-q", "--orphan", "again");
    add(path, "# Task 7\n\nCat's words\n")(copy);
    add("other.md", "# Other\n")(copy);
    git(copy, "branch", "-M", "main");
  }, "--force");
  const { text } = await desk.search({ note: path });
  assert.match(text, /Cat's words/);
  assert.doesNotMatch(text, /Ben/);
});

test("what they take out of the history on GitHub isn't kept here", async (t) => {
  const { desk, repository } = await moved("sam/purged");
  edit(t, repository, add("secret.md", "# Secret\n\nzebra\n"));
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue, with a quokka." })).isError);
  const blob = git(repository.at, "rev-parse", "main:secret.md");
  const held = async () => {
    let found;
    await service.stop();
    service.damage("quokka", (db) => (found = db.prepare("SELECT count(*) AS n FROM files WHERE path = ? AND data IS NOT NULL").get(`/git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`).n));
    await service.start();
    return found;
  };
  assert.equal(await held(), 1);
  edit(t, repository, (copy) => { git(copy, "checkout", "-q", "--orphan", "clean"); git(copy, "rm", "-q", "--cached", "secret.md"); rmSync(join(copy, "secret.md")); git(copy, "commit", "-qm", "Start again"); git(copy, "branch", "-M", "main"); }, "--force");
  assert.ok(!(await desk.save({ title: "Pen", text: "Red." })).isError);
  assert.equal(await held(), 0);
  assert.match((await desk.search({ words: "pen" })).text, /Red/);
  assert.match((await desk.search({ words: "blue" })).text, /# Hat/);
});

test("what was saved during a failed download goes to GitHub with what changed there", async (t) => {
  const { desk, repository } = await moved("sam/both");
  edit(t, repository, add("notes/shoes.md", "# Shoes\n\nSize 43.\n"));
  service.github.state.halfway = true;
  await desk.save({ title: "Boat", text: "Nine o'clock ferry." });
  service.github.state.halfway = false;
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.equal(git(repository.at, "ls-tree", "-r", "--name-only", "main").split("\n").length, 4);
  for (const words of ["ferry", "Size", "Blue"]) assert.match((await desk.search({ words })).text, new RegExp(words));
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
});

test("why GitHub didn't get a save is counted, without its words", async (t) => {
  const { desk, repository } = await moved("sam/turned-away");
  const counts = async () => Object.fromEntries((await service.rows("SELECT name, sum(count) AS n FROM counts WHERE name LIKE 'push_%' OR name LIKE 'look_%' OR name LIKE 'key_%' GROUP BY name")).map(({ name, n }) => [name, n]));
  const more = async (title) => {
    const before = await counts();
    assert.match((await desk.save({ title, text: "Blue." })).text, /safely saved yet/);
    return Object.entries(await counts()).filter(([name, n]) => n > (before[name] ?? 0)).map(([name]) => name).sort();
  };
  writeFileSync(join(repository.at, "hooks/pre-receive"), "#!/bin/sh\necho 'sam/turned-away is locked'\nexit 1\n", { mode: 0o755 });
  assert.deepEqual(await more("Hat"), ["push_refused"]);
  service.github.state.down = true;
  t.after(() => (service.github.state.down = false));
  // It asks for a new key after a push that failed, and GitHub refuses that too.
  assert.deepEqual(await more("Coat"), ["key_503"]);
});

test("Slugger hears once when one of our own desks is cut off for over 20 minutes, and not when it's back sooner", async (t) => {
  const [long, short] = [await moved("sam/cut-off", [{ title: "Key", text: "Long outage." }]), await moved("sam/held-up", [{ title: "Key", text: "Short outage." }])];
  await service.rows("UPDATE accounts SET ours = 1 WHERE json_extract(github, '$.name') IN ('sam/cut-off', 'sam/held-up')");
  t.after(() => (service.github.state.down = false));
  const waits = async ({ desk }, title) => assert.match((await desk.save({ title, text: "Blue." })).text, /safely saved yet/);
  const since = (words, minutes) => service.damage(words, (db) => db.prepare("INSERT OR REPLACE INTO facts VALUES ('cut_off', ?)").run(String(Date.now() - minutes * 60_000)));
  const facts = async (words) => { let value; await service.stop(); service.damage(words, (db) => (value = db.prepare("SELECT value FROM facts WHERE name = 'cut_off'").get()?.value)); await service.start(); return value; };
  const cutOff = async () => (await service.rows("SELECT coalesce(sum(count), 0) AS n FROM counts WHERE name = 'cut_off' AND ours = 1"))[0].n;
  service.github.state.down = true;
  for (const one of [long, short]) await waits(one, "Hat");
  await service.stop();
  since("Long outage", 21);
  since("Short outage", 5);
  await service.start();
  // A count that can't be made isn't lost: the next try makes it.
  await service.rows("ALTER TABLE counts RENAME TO away");
  await minuteLater();
  await service.rows("ALTER TABLE away RENAME TO counts");
  assert.equal(await cutOff(), 0);
  await waits(long, "Coat");
  // Nobody opens either desk: the next try by itself is enough.
  await minuteLater();
  assert.equal(await cutOff(), 1);
  assert.equal(await facts("Long outage"), "0", "it isn't counted again");
  await service.tick();
  const told = () => service.ouro.news.filter(({ what }) => what === "cut_off").map(({ event }) => event);
  assert.deepEqual(told(), ["one of our own desks still can't reach its repository, after over 20 minutes"]);
  service.github.state.down = false;
  for (const { desk } of [long, short]) assert.ok(!(await desk.save({ title: "Scarf", text: "Red." })).isError);
  for (const words of ["Long outage", "Short outage"]) assert.equal(await facts(words), null, "it starts afresh next time");
  await service.rows(`UPDATE counts SET count = 2, day = '${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)}' WHERE name = 'cut_off'`);
  await service.tick();
  assert.equal(told()[1], "one of our own desks still can't reach its repository, after over 20 minutes. That's 2 times in one day", "a second one is told too, and one from just before midnight");
});

test("small changes that waited while GitHub was out of reach are made to what is there by then", async (t) => {
  const { desk, repository } = await moved("sam/list", [{ title: "List", text: "- [ ] milk\n- [ ] eggs" }, { title: "Bins", text: "Tuesday." }, { title: "Plan", text: "Leave at 9am." }]);
  const month = new Date().toISOString().slice(0, 7);
  const { installation } = repository;
  const away = async (is) => { repository.installation = is ? 0 : installation; await service.stop(); await service.start(); };
  await away(true);
  const { note } = await desk.search({ note: `${month}/list` });
  for (const change of [{ note, add: "- [ ] bread" }, { note, find: "[ ] milk", text: "[x] milk" }, { note: `${month}/bins`, status: "done" }, { note: `${month}/plan`, find: "9am", text: "10am" }]) assert.ok((await desk.save(change)).isError, "it waits");
  edit(t, repository, (copy) => {
    for (const [path, text] of [["list", "# List\n\n- [ ] milk\n- [ ] eggs\n- [ ] tea\n"], ["bins", "# Bins\n\nWednesday.\n"], ["plan", "# Plan\n\nLeave at 11am.\n"]]) writeFileSync(join(copy, `notes/${month}/${path}.md`), text);
    git(copy, "commit", "-qam", "From my computer");
  });
  await away(false);
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  const show = (path) => git(repository.at, "show", `main:notes/${month}/${path}.md`);
  assert.equal(show("list"), "# List\n\n- [x] milk\n- [ ] eggs\n- [ ] tea\n- [ ] bread");
  assert.equal(show("bins"), "---\nstatus: done\n---\n\n# Bins\n\nWednesday.");
  assert.match((await desk.search({ note })).text, /^last changed: /m);
  // The piece it was to replace is gone, so both are kept.
  assert.match(show("plan"), /11am/);
  assert.match(show("plan-2"), /10am/);
});

test("small changes that waited in a desk from before each save kept its own commit are made to what is there too", async (t) => {
  const { desk, repository } = await moved("sam/earlier", [{ title: "List", text: "- milk" }]);
  const note = `${new Date().toISOString().slice(0, 7)}/list`;
  const { installation } = repository;
  repository.installation = 0;
  await service.stop();
  await service.start();
  for (const add of ["- bread", "- jam"]) assert.ok((await desk.save({ note, add })).isError, "it waits");
  edit(t, repository, add(`notes/${note}.md`, "# List\n\n- milk\n- tea\n"));
  repository.installation = installation;
  await service.stop();
  service.damage("- jam", (db) => db.exec("ALTER TABLE changes DROP COLUMN made; DROP TABLE again; CREATE TABLE carried (path TEXT PRIMARY KEY, was TEXT, content TEXT)"));
  await service.start();
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.equal(git(repository.at, "show", `main:notes/${note}.md`), "# List\n\n- milk\n- tea\n- bread\n- jam");
  assert.doesNotMatch(git(repository.at, "ls-tree", "-r", "--name-only", "main"), /list-2/);
});

test("what Desk can't take in from GitHub stays there, and nothing else stops", async (t) => {
  const { desk, repository } = await moved("sam/odd");
  // A file where the notes folder goes, while a note is waiting; then a note far too long for a chat.
  const { installation } = repository;
  repository.installation = 0;
  await service.stop();
  await service.start();
  assert.ok((await desk.save({ title: "Boat", text: "Nine o'clock ferry." })).isError);
  edit(t, repository, (copy) => { git(copy, "rm", "-rq", "notes"); add("notes", "my own file")(copy); });
  repository.installation = installation;
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.match((await desk.search({ words: "ferry" })).text, /Nine o'clock/);
  const theirs = git(repository.at, "ls-tree", "--name-only", "main").split("\n").find((name) => name.startsWith("notes-"));
  assert.equal(git(repository.at, "show", `main:${theirs}`), "my own file");
  edit(t, repository, add("notes/long.md", `# Everything\n\n${"All of it. ".repeat(850_000)}`));
  const saved = await desk.save({ title: "Pen", text: "Red." });
  assert.ok(!saved.isError, saved.text);
  const long = await desk.search({ note: "long" });
  assert.match(long.text, /# Everything\s+This note is too long to read or change here/);
  assert.match((await desk.search({ words: "zebra" })).text, /Too long to look inside, or damaged, so these may have it too:\n- long: Everything/);
  assert.match((await desk.save({ note: "long", version: long.version, text: "Shorter." })).text, /^Nothing was changed, because that note is too long/);
  assert.match((await desk.call("space_share", { title: "Ours", notes: ["long"] })).text, /^Nothing was shared, because long is too long/);
  assert.equal(git(repository.at, "cat-file", "-s", "main:notes/long.md"), "9350014");
  assert.match((await desk.search({ words: "pen" })).text, /Red/);
});

test("every Markdown file in the repository is a note, in whatever folder it is", async (t) => {
  const { desk, repository } = await moved("sam/files");
  edit(t, repository, (copy) => {
    mkdirSync(join(copy, "house/boiler"), { recursive: true });
    mkdirSync(join(copy, "2026-12"));
    writeFileSync(join(copy, "house/boiler/README.md"), "# Boiler\n\nThe engineer is Wrenfield. Parts are in [parts](parts.md).\n");
    writeFileSync(join(copy, "house/boiler/parts.md"), "# Parts\n\nA valve.\n");
    writeFileSync(join(copy, "house/list.json"), '{"Wrenfield": 1}');
    git(copy, "add", ".");
    git(copy, "commit", "-qm", "From my computer");
  });
  await minuteLater();
  const found = await desk.search({ words: "Wrenfield" });
  assert.match(found.text, /^note: house\/boiler\/README\.md$/m);
  assert.doesNotMatch(found.text, /list\.json/);
  const [, version] = /^version: (\S+)$/m.exec(found.text);

  const changed = await desk.save({ note: "house/boiler/README.md", version, text: "# Boiler\n\nThe engineer is Okafor." });
  assert.ok(!changed.isError, changed.text);
  assert.equal(git(repository.at, "show", "main:house/boiler/README.md"), "# Boiler\n\nThe engineer is Okafor.");
  assert.equal(git(repository.at, "show", "main:house/list.json"), '{"Wrenfield": 1}', "a file that isn't a note stays");
  assert.match((await desk.search({ note: "house/boiler/parts.md" })).text, /A valve/);
});

test("a tag called main isn't taken for the branch", async (t) => {
  const { desk, repository } = await moved("sam/tagged");
  edit(t, repository, (copy) => { git(copy, "tag", "main"); add("notes/shoes.md", "# Shoes\n\nSize 43.\n")(copy); git(copy, "push", "-q", "origin", "refs/tags/main"); git(copy, "push", "-q", "origin", "refs/heads/main"); git(copy, "tag", "-d", "main"); });
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.match((await desk.search({ words: "shoes" })).text, /Size 43/);
});

test("moving to another repository says when the first couldn't be read", async (t) => {
  const { desk, repository, web } = await moved("sam/before");
  edit(t, repository, add("notes/shoes.md", "# Shoes\n\nSize 43.\n"));
  repository.installation = 0;
  await service.stop();
  await service.start();
  const next = service.github.make("sam/after");
  assert.match((await web.press(await choose(web, "sam/after"), "Move it")).html, /on GitHub now\. Where it was before couldn't be read/);
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.equal(git(next.at, "log", "--format=%s", "main").split("\n").length, 2);
});

test("two people can't keep their desks in one repository", async () => {
  await moved("team/shared", []);
  const who = person();
  await (await connect(service, who)).save({ title: "Diary", text: "Mine." });
  const { web } = await open(who);
  const page = await choose(web, "team/shared");
  assert.ok(!page.html.includes("Use team/shared"));
  await assert.rejects(service.rows("UPDATE accounts SET github = (SELECT github FROM accounts WHERE github LIKE '%team/shared%')"));
});

test("a repository that refuses saves says so on the account page, and one that was emptied is filled again", async () => {
  const { desk, repository, web } = await moved("sam/refuses");
  git(repository.at, "config", "http.receivepack", "false");
  assert.ok((await desk.save({ title: "Pen", text: "Red." })).isError);
  assert.match((await web.visit(`${service.url}/account`)).html, /can't save there right now/);
  git(repository.at, "config", "http.receivepack", "true");
  git(repository.at, "update-ref", "-d", "refs/heads/main");
  assert.ok(!/can't save there/.test((await web.visit(`${service.url}/account`)).html));
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 2);
});

test("an empty repository is found among many", async (t) => {
  const seed = mkdtempSync(join(tmpdir(), "desk-hub-"));
  t.after(() => rmSync(seed, { recursive: true, force: true }));
  git(seed, "init", "-q", "-b", "main");
  add("index.html", "hello")(seed);
  for (let number = 0; number < 12; number += 1) git(seed, "push", "-q", service.github.make(`many/full${number}`, { size: 9 }).at, "main");
  const who = person();
  await connect(service, who);
  service.github.make("many/empty");
  assert.match((await (await open(who)).web.visit(`${service.url}/github`)).html, /Use many\/empty/);
});

test("deleting a desk leaves the repository on GitHub, and says so", async () => {
  const { who, desk, repository, web, page } = await moved("sam/stays");
  service.ouro.person = who;
  const asked = await web.press(page, "Delete my desk");
  assert.match(asked.html, /sam\/stays stays on GitHub/);
  assert.match((await web.press(asked, "Delete my desk")).html, /is being deleted/);
  await assert.rejects(desk.search({ words: "key" }));
  await service.rows("UPDATE accounts SET closed = closed - 120000 WHERE closed > 0");
  await service.tick();
  assert.equal((await service.rows("SELECT count(*) AS n FROM accounts WHERE closed > 0"))[0].n, 0);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 1);
});

test("someone further away gets their change in while Claude saves one note after another", async (t) => {
  const { desk, repository } = await moved("sam/nonstop");
  let saving = true;
  const saves = (async () => { for (let n = 0; saving; n += 1) assert.ok(!(await desk.save({ title: `Quick ${n}`, text: `${n}` })).isError); })();
  const copy = mkdtempSync(join(tmpdir(), "desk-hub-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  execFileSync("git", ["clone", "-q", repository.at, copy], { stdio: "ignore" });
  for (const name of ["one", "two", "three"]) {
    add(`${name}.md`, `# ${name}\n`)(copy);
    let tries = 0;
    for (let landed = false; !landed; tries += 1) {
      assert.ok(tries < 8, `${name} was refused ${tries} times`);
      git(copy, "pull", "-q", "--rebase", "origin", "main");
      // How long it takes them to push after they fetched.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try { git(copy, "push", "-q", "origin", "main"); landed = true; } catch {}
    }
  }
  saving = false;
  await saves;
  assert.match(git(repository.at, "ls-tree", "--name-only", "main"), /one\.md[\s\S]*three\.md[\s\S]*two\.md/);
});

// GitHub says how big a repository is in KB. This one is as real as the rest, and says it is past what Desk can hold.
const BIG = { size: 9_000_000 };
/** A desk in a repository too big to hold: `many` notes, and 8 MB of other files. */
async function big(t, name, many, { size = BIG.size, files = 40, bytes = 200_000, server = service } = {}) {
  const who = person();
  const desk = await connect(server, who);
  const [{ id }] = await server.rows("SELECT id FROM accounts ORDER BY rowid DESC LIMIT 1");
  const repository = server.github.make(name, { size });
  const copy = mkdtempSync(join(tmpdir(), "desk-hub-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  git(copy, "init", "-q", "-b", "main");
  add("old.md", "# Old\n\nzebra\n")(copy);
  rmSync(join(copy, "old.md"));
  mkdirSync(join(copy, "files"));
  for (let n = 0; n < files; n += 1) writeFileSync(join(copy, `files/${n}.bin`), randomBytes(bytes));
  for (let n = 0; n < many; n += 1) {
    mkdirSync(join(copy, `track-${n % 30}/task-${n}`), { recursive: true });
    writeFileSync(join(copy, `track-${n % 30}/task-${n}/task.md`), `# Task ${n}\n\nword${n} everywhere\n`);
  }
  add("list.md", "# List\n\n- [ ] milk\n")(copy);
  git(copy, "push", "-q", repository.at, "main");
  await server.rows(`UPDATE accounts SET github = '${JSON.stringify({ installation: 7, id: repository.id, name })}' WHERE id = '${id}'`);
  Object.assign(server.github.state, { taken: [], sends: Infinity });
  t.after(() => (server.github.state.sends = Infinity));
  return { who, id, desk, repository };
}
/** Loses the folder `path`, as it is there, from the store of the one desk that has a note with `word`. The service must be stopped. */
const lose = (repository, word, path) => { const tree = git(repository.at, "rev-parse", `main:${path}`); service.damage(word, (db) => assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`).changes, 1)); };
/** The same after a download that was stopped, so that once something changes on GitHub (`since`) all of it comes again and not just that folder. The service must be stopped. */
const loseAll = (repository, word, path) => {
  lose(repository, word, path);
  service.damage(word, (db) => db.exec("INSERT OR REPLACE INTO facts VALUES ('taking', '0')"));
};
const since = add("since.md", "# Since\n");
/** What a desk with a note with `word` says of itself. The service must be stopped. */
const factsOf = (word) => { let facts; service.damage(word, (db) => (facts = Object.fromEntries(db.prepare("SELECT name, value FROM facts").all().map(({ name, value }) => [name, value])))); return facts; };
const aDayLater = (word) => service.damage(word, (db) => assert.equal(db.prepare("UPDATE facts SET value = '0' WHERE name = 'whole_tried'").run().changes, 1));
const finds = async (desk, ...words) => { for (const word of words) assert.match((await desk.search({ words: word })).text, new RegExp(word), `${word} is found`); };
/** Stops each download as it begins and records whether it asked for only part. */
async function cutOff(desk, name, times) {
  const { github } = service;
  const { answer } = github;
  const downloads = [];
  let began;
  github.answer = (request, url, body, json, response) => {
    if (!url.pathname.startsWith(`/github/${name}.git/`) || !url.pathname.endsWith("/git-upload-pack") || !body.includes("command=fetch")) return answer(request, url, body, json, response);
    downloads.push(body.includes("filter blob:none"));
    began();
  };
  for (let stopped = 0; stopped < times; stopped += 1) {
    const begun = new Promise((resolve) => (began = resolve));
    const lost = desk.search({ words: "everywhere" }).catch(() => {});
    await begun;
    await service.stop();
    await lost;
    await service.start();
  }
  return { downloads, answer };
}
const downloaded = () => service.github.state.taken.reduce((sum, one) => sum + one, 0);

// Held whole, and just under the size at which only part of it would be.
for (const how of ["is damaged", "is put back to an earlier day"]) test(`a working desk of 48 MB whose store ${how} takes its repository again, answers meanwhile, and a save that waited lands once`, { timeout: 400_000 }, async (t) => {
  const { desk, repository } = await big(t, how === "is damaged" ? "sam/damaged-48" : "sam/put-back-48", 60, { size: 48_000, files: 24, bytes: 2_000_000 });
  const { github } = service;
  t.after(() => (github.state.down = false));
  assert.match((await desk.search({ words: "word7" })).text, /# Task 7/);
  assert.match((await desk.save({ title: "First", text: "A gecko." })).text, /^Saved\./);
  await service.stop();
  const putBack = service.keepStores();
  await service.start();
  if (how !== "is damaged") {
    assert.match((await desk.save({ title: "Second", text: "An okapi." })).text, /^Saved\./);
    edit(t, repository, add("theirs.md", "# Theirs\n\nA civet.\n"));
    await service.stop();
    putBack();
    await service.start();
  }
  github.state.down = true;
  assert.match((await desk.save({ title: "Waiting", text: "A tapir." })).text, /isn't safely saved yet/);
  await service.stop();
  if (how === "is damaged") loseAll(repository, "gecko", "track-7/task-7");
  github.state.down = false;
  await service.start();
  const before = downloaded();
  if (how === "is damaged") {
    assert.match((await desk.search({ words: "tapir" })).text, /# Waiting/);
    edit(t, repository, since);
  }
  const order = [];
  const save = desk.save({ note: "track-7/task-7/task.md", add: "- a lynx" }).then((done) => (order.push("save"), done));
  await new Promise((done) => setTimeout(done, 300));
  const search = desk.search({ words: "gecko" }).then((done) => (order.push("search"), done));
  assert.match((await search).text, /# First/);
  assert.match((await save).text, /^Saved\./);
  if (how === "is damaged") {
    assert.ok(downloaded() - before > 40_000_000, "all of it came again");
    assert.deepEqual(order, ["search", "save"], "a search didn't wait for that");
  } else assert.ok(downloaded() - before < 1_000_000, "only what is new came");
  for (const word of ["tapir", "lynx", "gecko", ...(how === "is damaged" ? [] : ["okapi", "civet"])]) {
    await finds(desk, word);
    assert.equal(git(repository.at, "grep", "-l", word, "main", "--", "*.md").split("\n").length, 1, `${word} is on GitHub once`);
  }
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((one) => /^Save .*waiting/i.test(one)).length, 1);
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
});

// 41 MB from GitHub made 500 MB here, and Cloudflare stopped the desk each time.
test("a desk held whole that grows past what can be stays whole until it is loaded again, and then only part of it comes, however that is stopped", { timeout: 400_000 }, async (t) => {
  const { who, desk, repository } = await big(t, "sam/grown", 60, { size: 1000, files: 1 });
  const { github } = service;
  const { answer } = github;
  t.after(() => Object.assign(github, { answer }) && (github.state.down = false));
  assert.match((await desk.search({ words: "word7" })).text, /# Task 7/);
  // Half at a time, because one download that is too much takes only part of it at once.
  for (const [from, more] of [[0, { title: "Grown", text: "A narwhal." }], [30, { note: "list.md", add: "- [ ] More" }]]) {
    edit(t, repository, (copy) => { const log = "some words more ".repeat(125_000); for (let n = from; n < from + 30; n += 1) add("log.txt", `${log}${n}\n`)(copy); });
    assert.match((await desk.save(more)).text, /^Saved\./);
  }
  const { web, page } = await open(who);
  github.state.down = true;
  assert.match((await desk.save({ title: "Waiting", text: "A tapir." })).text, /isn't safely saved yet/);
  await service.stop();
  assert.equal(factsOf("narwhal").part ?? null, null, "it is still held whole");
  loseAll(repository, "narwhal", "track-7/task-7");
  edit(t, repository, since);
  github.state.down = false;
  // Stopped once before any of it came, and twice after it was found to be too much.
  let begun;
  let stops = 0;
  github.answer = (request, url, body, json, response) => {
    const asked = url.pathname.startsWith("/github/sam/grown.git/") && url.pathname.endsWith("/git-upload-pack") && body.includes("command=fetch");
    if (!asked || stops === 3 || body.includes("filter blob:none") !== stops > 0) return answer(request, url, body, json, response);
    stops += 1;
    begun();
  };
  for (let n = 0; n < 3; n += 1) {
    // A try that got as far as all of it had put this back.
    if (n === 2) lose(repository, "narwhal", "track-7/task-7");
    const stopped = new Promise((done) => (begun = done));
    await service.start();
    const lost = desk.save({ note: "track-7/task-7/task.md", add: "- a lynx" }).then(({ text }) => assert.fail(`it answered without asking for all of it: ${text}`), () => {});
    await Promise.race([stopped, lost]);
    await service.stop();
    await lost;
  }
  assert.equal(factsOf("narwhal").taking, "2");
  assert.equal(factsOf("narwhal").loading, "3");
  // The try that was stopped had put it back. The folder that the waiting save is in is lost as well, and isn't in the part that comes.
  for (const path of ["track-7/task-7", "notes"]) lose(repository, "narwhal", path);
  edit(t, repository, add("notes/new.md", "# New\n\nA caracal.\n"));
  await service.start();
  assert.match((await desk.search({ words: "tapir" })).text, /# Waiting/);
  const { text } = await desk.save({ note: "track-7/task-7/task.md", add: "- a lynx" });
  assert.match(text, /^(Saved|Already saved)/);
  await finds(desk, "tapir", "lynx", "narwhal", "caracal", "word9");
  for (const word of ["tapir", "lynx", "narwhal"]) assert.equal(git(repository.at, "grep", "-c", word, "main", "--", "*.md").split("\n").length, 1, `${word} is on GitHub once`);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((one) => /Waiting/i.test(one)).length, 1);
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
  // A page they opened before that still offers it, and another repository can't have it either when they let Desk into that one instead.
  assert.match((await staleMove(web, page, repository)).html, /Nothing moved[\s\S]*only part of your desk here, so we can't move it back to us[\s\S]*can still read its repository/);
  assert.doesNotMatch((await web.visit(`${service.url}/account`)).html, /Keep it with us again/);
  service.github.make("sam/other");
  const { html: both } = await web.visit(`${service.url}/github`);
  assert.ok(both.includes("Use sam/grown") && !both.includes("Use sam/other"), "of both, only the one it is in can have it");
  repository.installation = 0;
  // Out of reach, it can't be said to be safe there, and with part of it here no other can take it.
  await service.stop();
  await service.start();
  for (const { html } of [await web.visit(`${service.url}/github`), await web.press(page, "Keep it with us again")]) {
    assert.match(html, /Nothing moved[\s\S]*only part of your desk here[\s\S]*can't reach its repository right now/);
    assert.doesNotMatch(html, /can still read|a new, empty one/);
  }
  repository.installation = 7;
  assert.match((await desk.save({ title: "Stayed", text: "An ibis." })).text, /^Saved\./);
  assert.match(git(repository.at, "log", "-1", "--format=%s", "main"), /stayed/i);
  await service.stop();
  assert.ok(Number(factsOf("narwhal").part) > 0, "only part of it is here now");
  service.damage("narwhal", (db) => assert.ok(db.prepare("SELECT sum(length(data)) AS n FROM files").get().n < 5_000_000, "what was written before goes"));
  await service.start();
});

test("a desk with a lot of notes answers with the first of them, takes saves meanwhile, and reads the rest with nobody asking", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/many-notes", 50, { size: 1000, files: 1 });
  edit(t, repository, (copy) => { mkdirSync(join(copy, "long")); for (let n = 0; n < 80; n += 1) add(`long/${n}.md`, `# Long ${n}\n\nlong${n}\n${"some words more ".repeat(56_000)}\n`)(copy); });
  const early = (await desk.search({ words: "everywhere" })).text;
  const left = Number(/Desk is still reading (\d+) of the notes on their desk, so/.exec(early)?.[1]);
  assert.ok(left > 0 && left < 131, `${left} were left after the first answer`);
  const { text } = await desk.save({ title: "Meanwhile", text: "A capybara." });
  assert.match(text, /^Saved\./);
  assert.equal((await desk.search({ words: "capybara" })).text.match(/# Meanwhile/g)?.length, 1, "what was just saved is found, once");
  await new Promise((done) => setTimeout(done, 15_000));
  assert.ok(!/still reading/.test((await desk.search({ words: "everywhere" })).text), "all of it was read with nobody asking");
  await finds(desk, "long0", "long79", "word7", "capybara");
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((one) => /Meanwhile/i.test(one)).length, 1);
});

test("a desk that is used all the time still gets the rest of its notes in search", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/always-busy", 50, { size: 1000, files: 1 });
  edit(t, repository, (copy) => { mkdirSync(join(copy, "long")); for (let n = 0; n < 80; n += 1) add(`long/${n}.md`, `# Long ${n}\n\nlong${n}\n${"some words more ".repeat(56_000)}\n`)(copy); });
  const left = async () => Number(/still reading (\d+)/.exec((await desk.search({ words: "everywhere" })).text)?.[1] ?? 0);
  // Three people save one note after another. The others begin while the first one's is on its way to GitHub, so that someone waits when the desk goes on reading.
  const { answer } = service.github;
  let begin;
  const begun = new Promise((done) => (begin = done));
  service.github.answer = async (request, url, ...rest) => {
    if (url.pathname.endsWith("/git-receive-pack")) {
      begin();
      await new Promise((done) => setTimeout(done, 400));
    }
    return answer(request, url, ...rest);
  };
  let [saves, during] = [0, 0];
  let going = true;
  const people = [1, 2, 3].map(async (one) => {
    if (one > 1) await begun;
    for (let n = 1; going; n += 1) {
      await new Promise((done) => setTimeout(done, one * 50));
      assert.match((await desk.save({ title: `Busy ${one}-${n}`, text: "A tapir." })).text, /^Saved\./);
      saves += 1;
    }
  });
  for (const until = Date.now() + 60_000; await left() && Date.now() < until; ) during = saves;
  going = false;
  await Promise.all(people);
  assert.equal(await left(), 0, "not all of it after a minute");
  assert.ok(during > 0, "it was used before the rest was there");
  await finds(desk, "long0", "long79", "tapir");
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((one) => /Busy/i.test(one)).length, saves);
});

async function filled(t, desk, pause = () => new Promise((done) => setTimeout(done, 250))) {
  let first, left;
  let fewest = Infinity;
  const counts = () => `Unread notes: ${first} at the start, ${left} at the last search.`;
  // Keep the last counts even if a search throws or the test itself times out.
  t.after(() => { if (!t.passed && left) t.diagnostic(counts()); });
  for (let quiet = 0; ; quiet += 1) {
    t.signal.throwIfAborted();
    const { text, isError } = await desk.search({ words: "everywhere" });
    assert.ok(!isError, text);
    if (!/still reading/.test(text)) {
      assert.match(text, /word\d+ everywhere/);
      left = 0;
      return;
    }
    const reading = /still reading ([1-9]\d*) of the notes/.exec(text);
    assert.ok(reading, text);
    left = Number(reading[1]);
    first ??= left;
    if (left < fewest) {
      fewest = left;
      quiet = 0;
    }
    if (quiet >= 40) assert.fail(`No progress in the last 40 searches. ${counts()} Lowest: ${fewest}.`);
    await pause();
  }
}

test("waiting for notes allows slow progress but stops when the unread count no longer falls", async (t) => {
  const wait = async (...counts) => {
    const search = () => {
      assert.ok(counts.length, "kept searching after the last reply");
      const left = counts.shift();
      return { text: left ? `Desk is still reading ${left} of the notes` : "word7 everywhere" };
    };
    await filled(t, { search }, () => {});
    assert.equal(counts.length, 0, "stopped before search was complete");
  };
  await wait(...Array(40).fill(601), ...Array(40).fill(201), 0);
  await assert.rejects(wait(900, 500, ...Array(40).fill(500)), /No progress.*900 at the start, 500 at the last search/);
  await assert.rejects(wait(601, 500, ...Array(20).fill([500, 501]).flat()), /No progress in the last 40 searches.*601 at the start, 501 at the last search\. Lowest: 500/);
  await assert.rejects(wait(601, "some"), /still reading some/);
  await assert.rejects(filled(t, { search: () => ({ isError: true, text: "Search failed" }) }), /Search failed/);
});

test("a repository too big to hold is filled in while it is used, and being stopped halfway loses nothing", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/filling", 1000);
  const { state } = service.github;
  // Its folders and the first notes come, and then nothing does.
  state.sends = 2;
  const early = await desk.search({ words: "everywhere" });
  assert.match(early.text, /Desk is still reading 601 of the notes on their desk, so it didn't look in all of them\. Search again in a minute\./);
  await service.stop();
  await service.start();
  assert.match((await desk.search({ words: "nothinghasthis" })).text, /None of the notes that Desk has read so far has those words[\s\S]*still reading 601/);
  // One that isn't here yet is read when it is asked for by name, and can be changed.
  const missing = (await Promise.all([0, 200, 400, 600, 800, 999].map(async (n) => ({ n, text: (await desk.search({ words: `word${n}` })).text })))).find(({ text }) => /None of the notes/.test(text));
  assert.ok(missing);
  const note = `track-${missing.n % 30}/task-${missing.n}/task.md`;
  const away = await desk.search({ note });
  assert.ok(away.isError);
  assert.match(away.text, /Desk hasn't read it yet[\s\S]*nothing is lost/);
  assert.match((await desk.save({ note, add: "- done" })).text, /^Nothing was changed\. That note is there, but Desk hasn't read it yet/);
  assert.match((await desk.save({ note, title: "Rewritten", text: "All new." })).text, /^Nothing was changed\. That note is there/, "it isn't saved as a new one");
  assert.match((await desk.call("space_share", { title: "Trip", notes: [note] })).text, /^Nothing was shared\. That note is there/);
  state.sends = 1;
  const { text: read } = await desk.search({ note });
  assert.match(read, new RegExp(`word${missing.n} everywhere`));
  assert.match(read, /last changed: Desk can't say when or by whom\. The history of this note is only in their repository on GitHub\./);
  state.sends = Infinity;
  const saved = await desk.save({ note, add: "- done" });
  assert.ok(!saved.isError, saved.text);
  assert.equal(git(repository.at, "show", `main:${note}`), `# Task ${missing.n}\n\nword${missing.n} everywhere\n\n- done`);
  // The rest comes with nobody asking.
  await filled(t, desk);
  for (const n of [0, 500, 999]) assert.match((await desk.search({ words: `word${n}` })).text, new RegExp(`# Task ${n}`));
  assert.ok(downloaded() < 1_000_000, `${downloaded()} bytes came, and the files that aren't notes are 8 MB`);
  assert.equal(git(repository.at, "ls-tree", "-r", "--name-only", "main").split("\n").length, 1041, "everything else is still there");
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
  // More than two helpings of new notes at once: the save that finds them doesn't put the last of them off.
  edit(t, repository, (copy) => { for (let n = 0; n < 900; n += 1) writeFileSync(join(copy, `new-${n}.md`), `# New ${n}\n\nfresh${n}\n`); git(copy, "add", "."); git(copy, "commit", "-qm", "Many"); });
  assert.match((await desk.save({ title: "Meanwhile", text: "One more." })).text, /^Saved\./);
  await filled(t, desk);
});

test("a repository too big to hold takes saves while others change it, and keeps nothing they took out", { timeout: 200_000 }, async (t) => {
  const { who, desk, repository } = await big(t, "sam/big", 50);
  const { state } = service.github;
  assert.match((await desk.search({ words: "milk" })).text, /# List/);
  edit(t, repository, (copy) => { writeFileSync(join(copy, "files/new.bin"), randomBytes(200_000)); add("secret.md", "# Secret\n\nquagga\n")(copy); });
  // Refused at first, because someone got there before it each time, once in the same note.
  state.taken = [];
  state.meanwhile = [() => edit(t, repository, add("list.md", "# List\n\n- [ ] milk\n- [ ] eggs\n")), () => edit(t, repository, add("theirs.md", "# Theirs\n"))];
  const saved = await desk.save({ note: "list.md", add: "- [ ] tea" });
  assert.ok(!saved.isError, saved.text);
  assert.equal(git(repository.at, "show", "main:list.md"), "# List\n\n- [ ] milk\n- [ ] eggs\n- [ ] tea");
  assert.ok(downloaded() < 20_000, `${state.taken}`);
  assert.match((await desk.search({ words: "quagga" })).text, /# Secret[\s\S]*/);
  assert.match((await desk.search({ note: "secret.md" })).text, /^last changed: .* by Sam$/m);
  assert.match((await desk.search({ note: "track-1/task-1/task.md" })).text, /^last changed: Desk can't say when or by whom\. The history of this note is only in their repository on GitHub\.$/m, "nobody is named for what is older than that");

  // A whole note from here and one from there: both stay.
  const { version } = await desk.search({ note: "track-2/task-2/task.md" });
  state.meanwhile = [() => edit(t, repository, add("track-2/task-2/task.md", "# Task 2\n\nFrom my computer.\n"))];
  const beside = await desk.save({ note: "track-2/task-2/task.md", version, text: "# Task 2\n\nFrom Claude." });
  assert.equal(beside.note, "track-2/task-2/task-2.md", beside.text);
  assert.match(git(repository.at, "show", "main:track-2/task-2/task.md"), /From my computer/);
  assert.match(git(repository.at, "show", "main:track-2/task-2/task-2.md"), /From Claude/);

  // It takes nothing for a while: the note waits here, and goes when it does.
  git(repository.at, "config", "http.receivepack", "false");
  assert.match((await desk.save({ title: "Boat", text: "Nine o'clock ferry." })).text, /isn't safely saved yet/);
  git(repository.at, "config", "http.receivepack", "true");
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.match(git(repository.at, "log", "-2", "--format=%s", "main"), /Hat[\s\S]*Boat|hat[\s\S]*boat/);

  const { web, page } = await open(who);
  assert.match(page.html, /earlier versions and your other files stay on GitHub/);
  assert.doesNotMatch(page.html, /Keep it with us again|can't save there/);
  const ready = await web.press(page, "Download a copy");
  const zip = (await web.visit(new URL(/href="(\/account\/desk\.zip[^"]+)"/.exec(ready.html)[1].replaceAll("&amp;", "&"), service.url))).html;
  assert.ok(zip.includes("Desk/track-1/task-1/task.md") && zip.includes("quagga") && zip.includes("is in your repository on GitHub") && !zip.includes("Desk/history.git/"));

  // Taken out of the history there, so nothing of it is left here.
  edit(t, repository, (copy) => { git(copy, "checkout", "-q", "--orphan", "clean"); git(copy, "rm", "-q", "--cached", "secret.md"); rmSync(join(copy, "secret.md")); git(copy, "commit", "-qm", "Start again"); git(copy, "branch", "-M", "main"); }, "--force");
  const after = await desk.save({ title: "Pen", text: "Red, with a kinkajou." });
  assert.ok(!after.isError, after.text);
  assert.match((await desk.search({ words: "quagga" })).text, /No note has those words/);
  assert.match((await desk.search({ words: "ferry" })).text, /Nine o'clock/);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 2);
  await service.stop();
  let left;
  service.damage("kinkajou", (db) => (left = [db.prepare("SELECT count(*) AS n FROM words WHERE words MATCH 'quagga'").get().n, db.prepare("SELECT count(*) AS n FROM due").get().n, db.prepare("SELECT count(*) AS n FROM files WHERE path LIKE '/git/objects/%' AND data IS NOT NULL").get().n]));
  await service.start();
  assert.deepEqual(left.slice(0, 2), [0, 0]);
  assert.ok(left[2] < 100, `${left[2]} objects are left: the folders as they are, and no older ones`);
  assert.equal(git(repository.at, "fsck", "--full", "--no-dangling"), "");
});

test("a folder put back as it was before a desk held in part began comes too", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/undone", 20);
  const plan = (text) => add("track-1/task-1/task.md", `# Plan\n\n${text}\n`);
  edit(t, repository, plan("walnut"));
  edit(t, repository, plan("cherry"));
  assert.match((await desk.search({ words: "cherry" })).text, /# Plan/);
  edit(t, repository, plan("walnut"));
  // As GitHub keeps it: it then knows everything that the desk's last commit leads back to, and takes the desk to have it.
  git(repository.at, "repack", "-qadb");
  assert.match((await desk.save({ title: "Hat", text: "Blue." })).text, /^Saved\./);
  assert.match((await desk.search({ words: "walnut" })).text, /# Plan/);
});

for (const lost of [false, true]) test(`too much came since for a desk held in part to take every commit, and a save that ${lost ? "got there, though the answer didn't come back," : "never got there"} is there once, by who made it`, { timeout: 200_000 }, async (t) => {
  const { id, repository } = await big(t, lost ? "sam/days-lost" : "sam/days", 20);
  const { github } = service;
  const key = randomBytes(24).toString("base64url");
  await service.rows(`INSERT INTO links VALUES ('${createHash("sha256").update(key).digest("hex")}', '${id}', 'jo')`);
  const save = async (args) => (await (await fetch(`${service.url}/mcp/${key}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_save", arguments: args } }) })).json()).result.content[0].text;
  const list = "desks/jo/list.md";
  const has = () => git(repository.at, "show", `main:${list}`);
  const theirs = (text) => (copy) => { mkdirSync(join(copy, "desks/jo"), { recursive: true }); add(list, text)(copy); };
  edit(t, repository, theirs("# List\n\n- [ ] milk\n"));
  assert.match(await save({ title: "First", text: "Here." }), /^Saved\./);

  const { answer } = github;
  t.after(() => (github.answer = answer));
  github.answer = async (request, url, body, json, response) => {
    if (!url.pathname.endsWith("/git-receive-pack")) return answer(request, url, body, json, response);
    if (lost && !/tea/.test(has())) await new Promise((end) => answer(request, url, body, json, { writeHead: () => ({ end }) }));
    json({}, 503);
  };
  assert.match(await save({ note: "list.md", add: "- [ ] tea" }), /isn't safely saved yet/);
  assert.equal(/tea/.test(has()), lost);
  edit(t, repository, (copy) => {
    // As big as thousands of commits.
    writeFileSync(join(copy, ".git/long"), randomBytes(4_000_000).toString("base64"));
    git(copy, "commit", "-q", "--allow-empty", "-F", ".git/long");
    theirs(`# List\n\n- [ ] milk\n- [ ] eggs\n${lost ? "- [ ] green tea\n" : ""}`)(copy);
  });
  github.answer = answer;
  assert.match(await save({ title: "Hat", text: "Blue." }), /^Saved\./);
  assert.equal(has(), `# List\n\n- [ ] milk\n- [ ] eggs\n- [ ] ${lost ? "green tea" : "tea"}`);
  assert.deepEqual(git(repository.at, "log", "--format=%an", "main", "--", list).split("\n"), lost ? ["Sam", "jo", "Sam"] : ["jo", "Sam", "Sam"]);
  assert.doesNotMatch(git(repository.at, "ls-tree", "-r", "--name-only", "main"), /list-2/);
});

for (const [counter, limit] of [["taking", "5"], ["loading", "23"]]) test(`after ${limit} stops a repository gets a clear answer, and is tried again a day later`, { timeout: 200_000 }, async (t) => {
  const name = `sam/endless-${limit}`;
  const { id, desk } = await big(t, name, 20);
  const { downloads, answer } = await cutOff(desk, name, 1);
  await service.stop();
  const store = (change) => service.stores((db) => db.prepare("SELECT value FROM facts WHERE name = 'name'").get()?.value === id && change(db));
  store((db) => db.prepare("UPDATE facts SET value = ? WHERE name = ?").run(limit, counter).changes);
  await service.start();
  assert.match((await desk.search({ words: "everywhere" })).text, /too big[\s\S]*safe on GitHub[\s\S]*earlier versions[\s\S]*once a day/);
  assert.match((await desk.save({ title: "Hat", text: "Blue." })).text, /^Nothing was saved, because Desk can't open their repository on GitHub/);
  assert.equal(downloads.length, 1, "it isn't asked for again");

  service.github.answer = answer;
  await service.stop();
  // As if that was more than a day ago.
  store((db) => db.prepare("UPDATE facts SET value = '0' WHERE name = 'tried'").run().changes);
  await service.start();
  service.github.state.halfway = true;
  assert.match((await desk.search({ words: "everywhere" })).text, /couldn't look just now/);
  service.github.state.halfway = false;
  assert.match((await desk.search({ words: "everywhere" })).text, /once a day/);
  await service.stop();
  store((db) => db.prepare("UPDATE facts SET value = '0' WHERE name = 'tried'").run().changes);
  await service.start();
  assert.match((await desk.search({ words: "everywhere" })).text, /everywhere/);
});

test("twenty stops before the first byte lead to a partial load, but an ordinary download failure doesn't count", { timeout: 200_000 }, async (t) => {
  const name = "sam/interrupted";
  const { id, desk } = await big(t, name, 3, { size: 1000, files: 1 });
  service.github.answer = (await cutOff(desk, name, 1)).answer;
  await service.stop();
  service.stores((db) => {
    if (db.prepare("SELECT value FROM facts WHERE name = 'name'").get()?.value !== id) return false;
    assert.equal(db.prepare("SELECT value FROM facts WHERE name = 'taking'").get().value, "0");
    assert.equal(db.prepare("UPDATE facts SET value = '19' WHERE name = 'loading' AND value = '1'").run().changes, 1);
    return true;
  });
  await service.start();
  // A refusal is an answer, not another stop.
  service.github.state.halfway = true;
  assert.ok((await desk.search({ words: "everywhere" })).isError);
  service.github.state.halfway = false;
  const { downloads, answer } = await cutOff(desk, name, 1);
  assert.deepEqual(downloads, [false], "the twentieth try still asked for everything");
  service.github.answer = answer;
  assert.match((await desk.save({ title: "After", text: "A rock hyrax." })).text, /^Saved\./);
  await service.stop();
  const facts = factsOf("rock hyrax");
  assert.equal(facts.loading, null);
  assert.ok(facts.part);
  await service.start();
});

test("a few early stops leave a desk whole and two late stops leave it in part only until a whole load works", { timeout: 200_000 }, async (t) => {
  const { who, desk, repository } = await big(t, "sam/twice", 20, { size: 1000, files: 1 });
  service.github.answer = (await cutOff(desk, "sam/twice", 6)).answer;
  edit(t, repository, (copy) => { for (let n = 0; n < 28; n += 1) add("log.txt", `${"some words more ".repeat(125_000)}${n}\n`)(copy); });
  assert.match((await desk.save({ title: "First", text: "A potoroo." })).text, /^Saved\./);
  await finds(desk, "word7", "potoroo");
  await service.stop();
  assert.equal(factsOf("potoroo").part ?? null, null);
  loseAll(repository, "potoroo", "track-7/task-7");
  edit(t, repository, since);
  service.damage("potoroo", (db) => db.exec("UPDATE facts SET value = '2' WHERE name = 'taking'"));
  await service.start();
  assert.match((await desk.save({ note: "track-7/task-7/task.md", add: "- a lynx" })).text, /^Saved\./);
  await finds(desk, "word7", "potoroo", "lynx");
  await service.stop();
  assert.ok(Number(factsOf("potoroo").part) > 0);
  aDayLater("potoroo");
  await service.start();
  // Don't make a save wait for the whole history. An ordinary update mustn't reset the day's clock either.
  edit(t, repository, add("latest.md", "# Latest\n\nAlpaca.\n"));
  assert.match((await desk.save({ title: "More", text: "A pika." })).text, /^Saved\./);
  await service.stop();
  assert.ok(factsOf("potoroo").part);
  await service.start();
  service.github.state.halfway = true;
  const { web, page: partial } = await open(who);
  assert.match(partial.html, /only part of it here/);
  assert.doesNotMatch(partial.html, /can't save there|Keep it with us again/);
  service.github.state.halfway = false;
  assert.doesNotMatch((await web.visit(`${service.url}/account`)).html, /Keep it with us again/);
  await service.stop();
  aDayLater("potoroo");
  await service.start();
  assert.match((await desk.search({ note: "track-1/task-1/task.md" })).text, /^last changed: .* by Sam$/m);
  await finds(desk, "potoroo", "lynx", "pika", "Alpaca");
  const page = await web.visit(`${service.url}/account`);
  assert.match((await web.press(page, "Keep it with us again")).html, /We keep your desk again/);
  await finds(desk, "potoroo", "lynx", "pika", "Alpaca");
});

test("a stalled daily history download holds up no search, and a save interrupts it and lands once on the partial desk", { timeout: 60_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/stalled-history", 2, { files: 0 });
  assert.match((await desk.save({ title: "Start", text: "A tamandua." })).text, /^Saved\./);
  await service.stop();
  repository.size = 1000;
  aDayLater("tamandua");
  await service.start();
  const { answer } = service.github;
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => { release.resolve(); service.github.answer = answer; });
  service.github.answer = async (request, url, body, ...rest) => {
    if (url.pathname.endsWith("/git-upload-pack") && body.includes("command=fetch") && !body.includes("filter")) {
      began.resolve();
      await release.promise;
    }
    return answer(request, url, body, ...rest);
  };
  const search = desk.search({ words: "tamandua" });
  await within(10, began.promise);
  assert.match((await within(10, search)).text, /# Start/, "a search doesn't wait for the history");
  const saved = await within(10, desk.save({ title: "Now", text: "A mara." }));
  assert.match(saved.text, /^Saved\./);
  assert.match((await within(10, search)).text, /tamandua/);
  release.resolve();
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((one) => /\/now$/.test(one)).length, 1);
  await finds(desk, "tamandua", "mara");
});

test("a desk that unpacks to more than we could hold since it was loaded doesn't move back to us", { timeout: 200_000 }, async (t) => {
  const { who, desk, repository } = await big(t, "sam/grown-since", 5, { size: 1000, files: 1 });
  assert.match((await desk.save({ title: "First", text: "A wombat." })).text, /^Saved\./);
  for (const from of [0, 30]) {
    edit(t, repository, (copy) => { const log = "some words more ".repeat(125_000); for (let n = from; n < from + 30; n += 1) add("log.txt", `${log}${n}\n`)(copy); });
    assert.match((await desk.save({ note: "list.md", add: `- [ ] ${from}` })).text, /^Saved\./);
  }
  const { web, page } = await open(who);
  assert.match((await web.press(page, "Keep it with us again")).html, /Nothing moved[\s\S]*only part of your desk here/);
  assert.match((await desk.save({ title: "Stayed", text: "An ibis." })).text, /^Saved\./);
  assert.match(git(repository.at, "log", "-1", "--format=%s", "main"), /stayed/i);
  await service.stop();
  aDayLater("wombat");
  await service.start();
  await finds(desk, "wombat", "ibis");
  assert.doesNotMatch((await web.visit(`${service.url}/account`)).html, /Keep it with us again/);
  await service.stop();
  assert.ok(Number(factsOf("wombat").whole_tried) > Date.now() + 20 * 86_400_000, "all of it was too much, so it isn't tried again tomorrow");
  await service.start();
  // Only the current files are kept on GitHub now, without the long history.
  edit(t, repository, (copy) => {
    git(copy, "checkout", "-q", "--orphan", "shorter");
    git(copy, "commit", "-qm", "Start again");
    git(copy, "branch", "-M", "main");
  }, "--force");
  assert.match((await desk.save({ title: "Today", text: "A binturong." })).text, /^Saved\./);
  assert.doesNotMatch((await web.visit(`${service.url}/account`)).html, /Keep it with us again/);
  await service.stop();
  aDayLater("wombat");
  await service.start();
  const smaller = await web.visit(`${service.url}/account`);
  assert.match((await web.press(smaller, "Keep it with us again")).html, /We keep your desk again/);
  await finds(desk, "wombat", "ibis", "binturong");
});

test("choosing only a second repository checks whether the first is still readable, even if it won't take a push", async (t) => {
  const { who, desk, repository } = await big(t, "sam/original", 2, { files: 0 });
  await finds(desk, "word1");
  const { web } = await open(who);
  const empty = service.github.make("sam/empty");
  const { answer } = service.github;
  let reads = 0;
  let onlyRead = false;
  service.github.answer = (request, url, body, json, response) => {
    if (url.pathname === "/github/user/installations/7/repositories") return json({ repositories: [empty] });
    if (onlyRead && url.pathname.endsWith("/access_tokens") && JSON.parse(body).permissions.contents !== "read") return json({}, 403);
    if (url.pathname === "/github/sam/original.git/info/refs" && url.searchParams.get("service") === "git-upload-pack") reads += 1;
    return answer(request, url, body, json, response);
  };
  git(repository.at, "config", "http.receivepack", "false");
  assert.match((await desk.save({ title: "Waiting", text: "A guanaco." })).text, /isn't safely saved yet/);
  onlyRead = true;
  reads = 0;
  const { html } = await web.visit(`${service.url}/github`);
  assert.equal(reads, 1);
  assert.deepEqual(service.github.state.asked.at(-1), { repository_ids: [repository.id], permissions: { contents: "read" } });
  assert.match(html, /Nothing moved[\s\S]*can still read/);
  assert.doesNotMatch(html, /can't reach|Everything is safe|Use sam\/empty/);
  onlyRead = false;
  git(repository.at, "config", "http.receivepack", "true");
  assert.match((await desk.save({ title: "Later", text: "A springbok." })).text, /^Saved\./);
  assert.equal(service.github.state.asked.at(-1).permissions.contents, "write");
  repository.installation = 0;
  await service.stop();
  await service.start();
  assert.match((await web.visit(`${service.url}/github`)).html, /can't reach its repository/);
});

test("when a desk can't open to check its repository the account page doesn't guess what is here", async (t) => {
  const { who } = await big(t, "sam/unchecked", 2, { files: 0 });
  service.github.state.down = true;
  const { page } = await open(who);
  assert.match(page.html, /couldn't check its repository/);
  assert.doesNotMatch(page.html, /can't save there|copy of all of it|Keep it with us again/);
  assert.match(page.html, /Choose it again/);
});

test("a note that isn't read yet isn't called missing, nor the desk empty", { timeout: 200_000 }, async (t) => {
  const { desk } = await big(t, "sam/unread", 5);
  service.github.state.sends = 1;
  assert.match((await desk.save({ note: "nowhere.md", add: "- done" })).text, /there is no note called nowhere\.md here\. Desk is still reading the notes there/);
});

test("an upgraded whole desk finds a change missed by an earlier repair and keeps it on the next edit", async (t) => {
  const { desk, repository } = await big(t, "sam/old-repair", 0, { size: 1000, files: 0 });
  const note = "plans/b.md";
  const original = "# Plan\n\nA cable car.\n";
  edit(t, repository, (copy) => {
    for (const name of ["trips", "plans"]) mkdirSync(join(copy, name));
    writeFileSync(join(copy, "trips/a.md"), "# Trip\n\nBy train.\n");
    add(note, original)(copy);
  });
  const { version } = await desk.search({ note });
  edit(t, repository, add(note, `${original}\nA funicular.\n`));
  assert.match((await desk.save({ note: "trips/a.md", add: "On Friday." })).text, /^Saved\./);
  await service.stop();
  // The old repair advanced both the Git head and `indexed`, but only updated the note it saved.
  service.damage("funicular", (db) => {
    db.prepare("UPDATE notes SET body = ?, version = ? WHERE name = ?").run(original, version, note);
    db.exec("INSERT INTO words (words) VALUES ('rebuild'); UPDATE facts SET value = '4' WHERE name = 'index'");
  });
  await service.start();
  const { answer } = service.github;
  let downloads = 0;
  service.github.answer = (request, url, body, ...rest) => {
    if (url.pathname === "/github/sam/old-repair.git/git-upload-pack" && body.includes("command=fetch")) downloads += 1;
    return answer(request, url, body, ...rest);
  };
  t.after(() => (service.github.answer = answer));
  assert.match((await desk.search({ words: "funicular" })).text, /plans\/b\.md/);
  assert.match((await desk.search({ note })).text, /A funicular\./);
  assert.match((await desk.save({ note, add: "From Desk." })).text, /^Saved\./);
  assert.equal(git(repository.at, "show", `main:${note}`), `${original}\nA funicular.\n\nFrom Desk.`);
  assert.match(git(repository.at, "show", "main:trips/a.md"), /On Friday\./);
  assert.equal(downloads, 0, "the current Git objects are already here");
});

test("a repair keeps what someone else changed meanwhile", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/repaired", 3, { size: 1000, files: 1 });
  const { github } = service;
  const { answer } = github;
  const { text, note: first } = await desk.save({ title: "First", text: "A numbat." });
  assert.match(text, /^Saved\./);
  const month = `notes/${first.split("/")[0]}`;
  const task = (n) => ({ lost: `track-${n}/task-${n}`, path: `track-${n}/task-${n}/task.md`, theirs: `# Task ${n}\n\nword${n} everywhere\n\nBen wrote this.\n`, save: { note: `track-${n}/task-${n}/task.md`, add: "- a lynx" }, ours: [`track-${n}/task-${n}/task.md`, `# Task ${n}\n\nword${n} everywhere\n\nBen wrote this.\n\n- a lynx`] });
  for (const { waits, lost, path, theirs, save, ours: [at, right] } of [{ waits: true, ...task(1) }, task(2), { lost: month, path: `${month}/plan.md`, theirs: "# Plan\n\nBen's.\n", save: { title: "Plan", text: "Ann's." }, ours: [`${month}/plan-2.md`, "# Plan\n\nAnn's."] }]) {
    github.state.down = Boolean(waits);
    if (waits) assert.match((await desk.save({ title: "Waiting", text: "A tapir." })).text, /isn't safely saved yet/);
    await service.stop();
    lose(repository, "numbat", lost);
    github.state.down = false;
    await service.start();
    // Ben's change comes after Desk looked, and while it asks for the lost folder.
    let asked = 0;
    github.answer = (request, url, ...rest) => {
      if (url.pathname === "/github/sam/repaired.git/git-upload-pack" && (asked += 1) === 1) edit(t, repository, (copy) => { mkdirSync(join(copy, path, ".."), { recursive: true }); add(path, theirs)(copy); });
      return answer(request, url, ...rest);
    };
    assert.match((await desk.save(save)).text, /^Saved\./);
    github.answer = answer;
    assert.ok(asked >= 1, "it asked for the folder");
    assert.equal(git(repository.at, "show", `main:${at}`), right);
    if (at !== path) assert.equal(git(repository.at, "show", `main:${path}`), theirs.trim());
  }
  assert.equal(git(repository.at, "grep", "-l", "tapir", "main", "--", "*.md").split("\n").length, 1);
});

test("a folder that is lost while a waiting save and GitHub have changed the same note doesn't shut the desk", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/shut", 3, { size: 1000, files: 1 });
  const { state } = service.github;
  assert.match((await desk.save({ title: "First", text: "A bilby." })).text, /^Saved\./);
  const note = "track-1/task-1/task.md";
  const { version } = await desk.search({ note });
  state.down = true;
  assert.match((await desk.save({ note, version, text: "# Task 1\n\nOurs." })).text, /isn't safely saved yet/);
  await service.stop();
  lose(repository, "bilby", "track-2/task-2");
  state.down = false;
  edit(t, repository, add(note, "# Task 1\n\nTheirs.\n"));
  await service.start();
  assert.match((await desk.save({ title: "Second", text: "A quokka." })).text, /^Saved\./);
  await finds(desk, "Ours", "Theirs", "quokka", "word2");
  assert.equal(git(repository.at, "show", `main:${note}`), "# Task 1\n\nTheirs.");
  assert.equal(git(repository.at, "show", "main:track-1/task-1/task-2.md"), "# Task 1\n\nOurs.");
});

test("notes that can't be read or are too long hold up no others, and no save that waits", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/unreadable", 20, { size: 1000, files: 1 });
  const { state } = service.github;
  assert.match((await desk.save({ title: "First", text: "A tenrec." })).text, /^Saved\./);
  // As many characters as a note can have here is up to 3 MB, and one more is too many.
  edit(t, repository, add("nihon.md", `# Nihon\n\n${"長い話です".repeat(190_000)}`));
  edit(t, repository, add("longer.md", `# Longer\n\n${"長い話です".repeat(200_000)}`));
  assert.match((await desk.save({ title: "Second", text: "A numbat." })).text, /^Saved\./);
  assert.match((await desk.search({ note: "longer.md" })).text, /# Longer\n\nThis note is too long to read or change here/);
  assert.match((await desk.save({ note: "nihon.md", add: "- a serval" })).text, /^Saved\./);
  assert.equal(git(repository.at, "grep", "-c", "serval", "main", "--", "nihon.md"), "main:nihon.md:1");
  state.down = true;
  assert.match((await desk.save({ title: "Waiting", text: "A tapir." })).text, /isn't safely saved yet/);
  await service.stop();
  // One whose text is lost here, and one that is nowhere.
  const lost = git(repository.at, "rev-parse", "main:track-7/task-7/task.md");
  service.damage("tenrec", (db) => {
    assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${lost.slice(0, 2)}/${lost.slice(2)}`).changes, 1);
    for (const [path, oid] of [["track-7/task-7/task.md", lost], ["nowhere.md", "f".repeat(40)], ["track-8/task-8/task.md", git(repository.at, "rev-parse", "main:track-8/task-8/task.md")]]) db.prepare("INSERT INTO due VALUES (?, ?)").run(path, oid);
    db.prepare("UPDATE notes SET version = 'old' WHERE name LIKE 'track-7/%' OR name LIKE 'track-8/%'").run();
  });
  state.down = false;
  await service.start();
  // The alarm comes within a minute of the save, and nobody saves until then. What GitHub says it doesn't have isn't given up at once.
  const landed = () => git(repository.at, "ls-tree", "-r", "--name-only", "main").includes("/waiting.md");
  const still = async () => /still reading 1 of/.test((await desk.search({ words: "everywhere" })).text);
  for (const until = Date.now() + 100_000; Date.now() < until && !(landed() && (await still())); ) await new Promise((next) => setTimeout(next, 1000));
  assert.ok(landed(), "the save that waited is there");
  assert.match((await desk.search({ note: "nowhere.md" })).text, /hasn't read it yet/);
  await service.stop();
  // As if it had said so for a day.
  service.damage("tenrec", (db) => assert.equal(db.prepare("UPDATE refused SET since = since - 86400000, next = 0").run().changes, 1));
  await service.start();
  await desk.search({ words: "everywhere" });
  assert.match((await desk.search({ note: "nowhere.md" })).text, /or damaged/);
  for (const n of [7, 8]) assert.equal((await desk.search({ note: `track-${n}/task-${n}/task.md` })).version, git(repository.at, "rev-parse", `main:track-${n}/task-${n}/task.md`).slice(0, 12));
  assert.match((await desk.save({ title: "Third", text: "A quoll." })).text, /^Saved\./);
  assert.equal(git(repository.at, "grep", "-l", "tapir", "main", "--", "*.md").split("\n").length, 1);
});

function refuseNote(response, oid) {
  const line = `ERR upload-pack: not our ref ${oid}`;
  response.writeHead(200, { "content-type": "application/x-git-upload-pack-result" }).end(`${(line.length + 4).toString(16).padStart(4, "0")}${line}`);
}

test("asking for the same missing note after 50 seconds doesn't postpone the other 17 notes or a waiting save", { timeout: 100_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/plan", 16, { files: 0 });
  const note = "trips/plan.md";
  edit(t, repository, (copy) => {
    mkdirSync(join(copy, "trips"));
    add(note, "# Plan\n\nA caribou.\n")(copy);
  });
  const oid = git(repository.at, "rev-parse", `main:${note}`);
  const { github } = service;
  const { answer } = github;
  github.state.sends = 1;
  assert.match((await desk.search({ words: "everywhere" })).text, /still reading 18/);
  github.state.sends = Infinity;
  git(repository.at, "config", "http.receivepack", "false");
  assert.match((await desk.save({ title: "Waiting", text: "A saiga." })).text, /isn't safely saved yet/);
  git(repository.at, "config", "http.receivepack", "true");
  let batches = 0;
  const sent = Promise.withResolvers();
  t.after(() => { github.answer = answer; });
  github.answer = (request, url, body, json, response) => {
    if (!url.pathname.startsWith("/github/sam/plan.git/")) return answer(request, url, body, json, response);
    if (body.includes(`want ${oid}`)) return refuseNote(response, oid);
    if (url.pathname.endsWith("/git-receive-pack")) response.once("finish", sent.resolve);
    if (url.pathname.endsWith("/git-upload-pack") && body.includes("command=fetch")) batches += 1;
    return answer(request, url, body, json, response);
  };
  assert.match((await desk.search({ note })).text, /hasn't read it yet/);
  await new Promise((done) => setTimeout(done, 50_000));
  assert.match((await desk.search({ note })).text, /hasn't read it yet/);
  await within(15, sent.promise);
  assert.match((await desk.search({ words: "everywhere" })).text, /still reading 1 of/);
  await finds(desk, "word0", "word15", "milk", "saiga");
  assert.equal(batches, 1);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((one) => /\/waiting$/.test(one)).length, 1);
});

test("a search yields to a waiting save after the first refused note and the alarm asks for the other 399", { timeout: 200_000 }, async (t) => {
  const server = await startService({ entry: "test/links-worker.js" });
  t.after(() => server.close());
  const { desk, repository } = await big(t, "sam/queue", 399, { files: 0, server });
  const { github } = server;
  const { answer } = github;
  const first = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const last = Promise.withResolvers();
  const refused = new Set();
  let atPush;
  github.state.queued = queued.resolve;
  github.answer = async (request, url, body, json, response) => {
    if (url.pathname.endsWith("/git-receive-pack")) atPush = refused.size;
    if (!url.pathname.endsWith("/git-upload-pack") || body.includes("filter blob:none")) return answer(request, url, body, json, response);
    const [, oid] = /want ([0-9a-f]{40})/.exec(body);
    first.resolve();
    await queued.promise;
    refused.add(oid);
    refuseNote(response, oid);
    if (refused.size === 400) last.resolve();
  };
  const search = desk.search({ words: "everywhere" });
  await first.promise;
  assert.match((await desk.save({ title: "Meanwhile", text: "A pelican." })).text, /^Saved\./);
  assert.equal(atPush, 1);
  assert.match((await search).text, /still reading 400/);
  await last.promise;
  assert.match(git(repository.at, "log", "-1", "--format=%s", "main"), /meanwhile/i);
});

test("an alarm that catches up on GitHub yields after one refusal even when another batch is due", { timeout: 60_000 }, async (t) => {
  const server = await startService({ entry: "test/links-worker.js" });
  t.after(() => server.close());
  const { desk, repository } = await big(t, "sam/catch-up", 1, { files: 0, server });
  await finds(desk, "word0");
  edit(t, repository, (copy) => {
    for (let n = 0; n < 18; n += 1) writeFileSync(join(copy, `later-${n}.md`), `# Later ${n}\n`);
    git(copy, "add", ".");
    git(copy, "commit", "-qm", "More notes");
  });
  const { github } = server;
  const { answer } = github;
  const filling = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const atPush = [];
  let refused = 0;
  github.state.pushed = () => {
    atPush.push(refused);
    if (atPush.length === 1) edit(t, repository, add("new.txt", "Catch up before filling."));
  };
  github.answer = async (request, url, body, json, response) => {
    if (!url.pathname.endsWith("/git-upload-pack") || body.includes("filter")) return answer(request, url, body, json, response);
    const [, oid] = /want ([0-9a-f]{40})/.exec(body);
    if (++refused === 2) {
      github.state.queued = queued.resolve;
      filling.resolve();
      await queued.promise;
    }
    refuseNote(response, oid);
  };
  assert.match((await desk.save({ title: "First", text: "One." })).text, /^Saved\./);
  await filling.promise;
  assert.match((await desk.save({ title: "Second", text: "Two." })).text, /^Saved\./);
  assert.deepEqual(atPush, [1, 2]);
});

/** What `asked` answers, or an error when that takes longer than `seconds`. */
const within = (seconds, asked) => Promise.race([asked, new Promise((_, no) => setTimeout(no, seconds * 1000, new Error(`no answer in ${seconds} s`)))]);
/** Puts notes with these `oids` among those that `desk` hasn't read, none of which GitHub has, and answers how often it was asked for one. */
async function nowhere(t, repository, word, oids) {
  const { github } = service;
  const { answer } = github;
  t.after(() => Object.assign(github, { answer }));
  await service.stop();
  service.damage(word, (db) => { for (const [n, oid] of oids.entries()) db.prepare("INSERT INTO due VALUES (?, ?)").run(`nowhere-${n}.md`, oid); });
  let asked = 0;
  github.answer = (request, url, body, json, response) => {
    if (oids.some((oid) => body.includes(`want ${oid}`))) asked += 1;
    return answer(request, url, body, json, response);
  };
  await service.start();
  return () => asked;
}
for (const [what, word, wants] of [["reads", "wallaby", (desk, note) => desk.search({ note })], ["adds to", "echidna", (desk, note) => desk.save({ note, add: "- a serval" })]]) test(`someone who ${what} a note that GitHub doesn't have is told so, and holds up nobody's save`, { timeout: 200_000 }, async (t) => {
  const { who, desk, repository } = await big(t, `sam/no-${word}`, 5, { size: 1000, files: 1 });
  assert.match((await desk.save({ title: "First", text: `A ${word}.` })).text, /^Saved\./);
  const asked = await nowhere(t, repository, word, ["f".repeat(40)]);
  const other = await connect(service, who);
  const wanted = wants(desk, "nowhere-0.md");
  wanted.catch(() => {});
  assert.match((await within(20, other.save({ title: "Meanwhile", text: "A quoll." }))).text, /^Saved\./);
  assert.match((await within(20, wanted)).text, /hasn't read it yet/);
  assert.ok(asked() <= 3, `GitHub was asked ${asked()} times`);
});

test("six notes with the same missing text count as one refusal and all settle after a day", async (t) => {
  const { desk, repository } = await big(t, "sam/same-text", 1, { files: 0 });
  assert.match((await desk.save({ title: "First", text: "A tarsier." })).text, /^Saved\./);
  const oid = "c".repeat(40);
  const asked = await nowhere(t, repository, "tarsier", Array(6).fill(oid));
  await service.stop();
  service.damage("tarsier", (db) => db.prepare("INSERT INTO refused VALUES (?, ?, 0)").run(oid, Date.now() - 86_400_000));
  await service.start();
  assert.doesNotMatch((await desk.search({ words: "tarsier" })).text, /still reading/);
  for (let n = 0; n < 6; n += 1) assert.match((await desk.search({ note: `nowhere-${n}.md` })).text, /or damaged/);
  assert.equal(asked(), 1);
});

test("many notes that GitHub doesn't have are asked for a few at a time, and a save goes first", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/many-nowhere", 5, { size: 1000, files: 1 });
  assert.match((await desk.save({ title: "First", text: "A bandicoot." })).text, /^Saved\./);
  const asked = await nowhere(t, repository, "bandicoot", Array.from({ length: 200 }, (_, n) => createHash("sha1").update(`${n}`).digest("hex")));
  // Nobody has asked for the rest yet, so this search begins on them.
  assert.match((await within(20, desk.search({ words: "bandicoot" }))).text, /A bandicoot/);
  assert.ok(asked() > 0 && asked() <= 10, `GitHub was asked ${asked()} times for the first answer`);
  const { answer } = service.github;
  let seen;
  const going = new Promise((done) => (seen = done));
  service.github.answer = (request, url, body, ...rest) => { if (body.includes("command=fetch")) seen(); return answer(request, url, body, ...rest); };
  await within(100, going);
  const before = asked();
  assert.match((await within(20, desk.save({ title: "Meanwhile", text: "A quoll." }))).text, /^Saved\./);
  assert.ok(asked() - before <= 5, `the save waited for ${asked() - before} of them`);
  await finds(desk, "word3", "quoll");
});

test("a note that GitHub says once that it doesn't have is found when it is asked again", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/behind", 5);
  const { github } = service;
  const { answer } = github;
  t.after(() => Object.assign(github, { answer }));
  assert.match((await desk.save({ title: "First", text: "A pademelon." })).text, /^Saved\./);
  edit(t, repository, add("late.md", "# Late\n\nA dunnart.\n"));
  const oid = git(repository.at, "rev-parse", "main:late.md");
  let refused = 0;
  github.answer = (request, url, body, json, response) => {
    if (refused || !body.includes(`want ${oid}`)) return answer(request, url, body, json, response);
    refused += 1;
    refuseNote(response, oid);
  };
  assert.match((await desk.save({ title: "Second", text: "A quoll." })).text, /^Saved\./);
  assert.equal(refused, 1);
  assert.match((await desk.search({ words: "dunnart" })).text, /still reading/);
  assert.match((await desk.save({ note: "late.md", add: "- a serval" })).text, /^Saved\./);
  await finds(desk, "dunnart", "serval", "quoll");
  assert.match(git(repository.at, "show", "main:late.md"), /dunnart[\s\S]*serval/);
});

test("fifty saves at once each have their own answer, searchable text and commit before and after a move", async (t) => {
  const who = person();
  const desk = await connect(service, who);
  const seed = await desk.save({ title: "Meetings", text: "Attendance lists." });
  assert.match(seed.text, /^Saved\./);
  const { at } = service.github.make("sam/meetings");
  const expected = new Map();
  for (const where of ["ours", "github"]) {
    if (where === "github") {
      const { web } = await open(who);
      assert.match((await web.press(await choose(web, "sam/meetings"), "Move it")).html, /Your desk is on GitHub now/);
      await service.stop();
      await service.start();
      assert.equal((await desk.search({ note: seed.note })).version, seed.version);
    }
    const notes = Array.from({ length: 50 }, (_, n) => ({ title: `Meeting ${where} ${n}`, text: `Attendee ${where}fox${n}.` }));
    const start = Date.now();
    const answers = await Promise.all(notes.map((note) => desk.save(note)));
    t.diagnostic(`${where}: ${Date.now() - start} ms to the last answer`);
    await Promise.all(answers.map(async ({ text, note, version }, n) => {
      assert.match(text, /^Saved\./);
      const found = await desk.search({ words: `${where}fox${n}` });
      assert.equal(found.note, note);
      assert.equal(found.version, version);
      assert.ok(found.text.includes(notes[n].text));
      const body = `# ${notes[n].title}\n\n${notes[n].text}\n`;
      const { oid } = await isomorphic.hashBlob({ object: Buffer.from(body) });
      assert.equal(oid.slice(0, 12), version);
      expected.set(`notes/${note}.md`, oid);
    }));
  }
  assert.equal(expected.size, 100);
  assert.equal(git(at, "rev-list", "--count", "main"), "101");
  const history = git(at, "log", "-100", "--format=%H", "--raw", "--no-abbrev", "main").split(/\n+/);
  assert.equal(history.length, 200);
  for (let i = 0; i < history.length; i += 2) {
    assert.match(history[i], /^[a-f0-9]{40}$/);
    const [, oid, path] = / ([a-f0-9]{40}) A\t(.+)$/.exec(history[i + 1]);
    assert.equal(oid, expected.get(path));
    expected.delete(path);
  }
  assert.equal(expected.size, 0);
  assert.equal(git(at, "fsck", "--strict"), "");
});
