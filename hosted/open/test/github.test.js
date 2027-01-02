import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import isomorphic from "isomorphic-git";
import { connect, person } from "./service.js";
import { service, git, open, choose, moved, edit, add, staleMove, big, finds } from "./github.js";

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
  // Unlike the background job, this search must notice the change when its own cache expires.
  await new Promise((resolve) => setTimeout(resolve, 61_000));
  const found = await desk.search({ words: "key" });
  assert.match(found.text, /With Jo now/);
  assert.ok(!/blue pot/.test(found.text));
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
