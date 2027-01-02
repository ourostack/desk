import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import isomorphic from "isomorphic-git";
import { service, git, edit, add, BIG, onGitHub } from "./github.js";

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
