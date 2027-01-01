import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { retry } from "./alarms.js";
import { service, git, moved, edit, add, big } from "./github.js";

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
  const accounts = await service.rows("UPDATE accounts SET ours = 1 WHERE json_extract(github, '$.name') IN ('sam/cut-off', 'sam/held-up') RETURNING id, json_extract(github, '$.name') AS repo");
  const outage = (repo) => retry(service, accounts.find((account) => account.repo === repo).id, "GitHub answered 503");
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
  try {
    await outage("sam/cut-off");
  } finally {
    await service.rows("ALTER TABLE away RENAME TO counts");
  }
  assert.equal(await cutOff(), 0);
  await outage("sam/held-up");
  assert.equal(await cutOff(), 0, "a short outage isn't counted even when counting works");
  await waits(long, "Coat");
  // Nobody opens either desk: the next try by itself is enough.
  await outage("sam/cut-off");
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
  await service.tick();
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
