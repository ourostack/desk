import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { browser, connect, person, startService } from "./service.js";

let service;
before(async () => { service = await startService(); });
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
async function moved(name, notes = [{ title: "Spare key", text: "With Jo." }]) {
  const who = person();
  const desk = await connect(service, who);
  for (const note of notes) assert.ok(!(await desk.save(note)).isError);
  const repository = service.github.make(name);
  const { web } = await open(who);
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
const add = (path, text) => (copy) => { writeFileSync(join(copy, path), text); git(copy, "add", "."); git(copy, "commit", "-qm", "From my computer"); };
const minuteLater = () => new Promise((resolve) => setTimeout(resolve, 61_000));

test("a desk moves to its owner's GitHub with all its history, and Claude saves there from then on", async (t) => {
  const who = person();
  const sam = await connect(service, who);
  const first = await sam.save({ title: "Trip", text: "Lisbon in May." });
  await sam.save({ note: first.note, version: first.version, text: "Lisbon in June." });
  const { web, page } = await open(who);
  const how = await web.press(page, "Move to GitHub");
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
  assert.match(page.html, /We can't reach it right now/);

  // Chosen again: the waiting note goes there.
  repository.installation = 8;
  const back = await web.press(await choose(web, "sam/away"), "Move it");
  assert.match(back.html, /Your desk is on GitHub now/);
  assert.ok(!/can't reach it/.test(back.html));
  assert.ok(!(await desk.save({ title: "Shoes", text: "43." })).isError);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 3);

  repository.installation = 0;
  await service.stop();
  await service.start();
  const ours = await web.press(await web.visit(`${service.url}/account`), "Keep it with us again");
  assert.match(ours.html, /We keep your desk again/);
  assert.ok(!(await desk.save({ title: "Hat", text: "Blue." })).isError);
  assert.match((await desk.search({ words: "boat" })).text, /Nine/);
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").length, 3, "GitHub keeps what it had");
});

test("a lost desk comes back from GitHub, and changes there turn up within a minute", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await moved("sam/lost", [{ title: "Spare key", text: "Under the blue pot." }]);
  await service.stop();
  service.damage("blue pot", (db) => { for (const table of ["files", "facts", "notes", "carried"]) db.exec(`DELETE FROM ${table}`); db.exec("INSERT INTO words (words) VALUES ('delete-all')"); });
  await service.start();
  assert.match((await desk.search({ words: "key" })).text, /blue pot/);
  // Its owner took a commit back there, and wrote another.
  edit(t, repository, (copy) => { git(copy, "checkout", "-q", "--orphan", "again"); git(copy, "branch", "-M", "main"); add("notes/2026-12/spare-key.md", "# Spare key\n\nWith Jo now.\n")(copy); }, "--force");
  await minuteLater();
  const found = await desk.search({ words: "key" });
  assert.match(found.text, /With Jo now/);
  assert.ok(!/blue pot/.test(found.text));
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
