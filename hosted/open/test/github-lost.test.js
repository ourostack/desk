import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import isomorphic from "isomorphic-git";
import { retry } from "./alarms.js";
import { service, git, edit, add, BIG, onGitHub } from "./github.js";

test("named searches during recovery don't wait for the rebuilt save to reach GitHub", { timeout: 200_000 }, async (t) => {
  const { desk, repository, show, inspect, alarms } = await onGitHub(t, "sam/replaying", add("a.md", "# A\n\nanteater\n"), BIG);
  const { github } = service;
  const { answer, state } = github;
  assert.match((await desk.search({ note: "a.md" })).text, /anteater/);
  state.down = true;
  assert.match((await desk.save({ note: "a.md", add: "tapir" })).text, /isn't safely saved yet/);
  state.down = false;
  await service.stop();
  const { oid } = await isomorphic.hashBlob({ object: Buffer.from("# A\n\nanteater\n\ntapir\n") });
  inspect((db) => assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`).changes, 1));
  await service.start();

  let looks = 0;
  let remote, searches, finished;
  t.after(() => { github.answer = answer; });
  github.answer = async (request, url, body, ...rest) => {
    // Packing fails after the first look. A remote edit arrives before Desk rebuilds the append.
    if (url.pathname.endsWith("/info/refs") && ++looks === 2) {
      edit(t, repository, (copy) => {
        add("b.md", "# B\n\nbadger\n")(copy);
        add("c.md", "# C\n\ncaribou\n")(copy);
        add("a.md", "# A\n\nfrom GitHub\n")(copy);
      });
      remote = git(repository.at, "rev-parse", "main:a.md");
    }
    if (remote && !searches && body.includes(`want ${remote}`)) {
      searches = Promise.all(["b.md", "c.md"].map((note) => desk.search({ note }))).then((found) => ({ found, finished }));
      await new Promise((done) => setTimeout(done, 1000));
    }
    return answer(request, url, body, ...rest);
  };
  state.pushed = async () => {
    await new Promise((done) => setTimeout(done, 10_000));
    finished = true;
  };
  t.after(() => { delete state.pushed; });
  await alarms(1);
  assert.ok(finished, "the rebuilt save reached GitHub");
  assert.ok(searches, "both searches started during replay");
  const { found, finished: late } = await searches;
  assert.ok(!late, "the searches answered before GitHub replied to the push");
  assert.match(found[0].text, /badger|Desk hasn't read it yet/);
  assert.match(found[1].text, /caribou|Desk hasn't read it yet/);
  assert.equal(show("a.md"), "# A\n\nfrom GitHub\n\ntapir");
});

for (const refused of [false, true]) test(`unread notes don't wait for a push${refused ? " that is refused" : ""} when replay stopped between two edits`, { timeout: 200_000 }, async (t) => {
  const { desk, repository, show, inspect, alarms } = await onGitHub(t, refused ? "sam/interrupted-refused" : "sam/interrupted", (copy) => {
    for (const name of ["a", "b", "c"]) add(`${name}.md`, `# ${name}\n`)(copy);
  }, BIG);
  const { github } = service;
  const { answer, state } = github;
  await desk.search();
  const [{ id }] = await service.rows("SELECT id FROM accounts ORDER BY rowid DESC LIMIT 1");
  state.down = true;
  for (const note of ["a.md", "b.md"]) assert.match((await desk.save({ note, add: "tapir" })).text, /isn't safely saved yet/);
  state.down = false;
  await service.stop();
  // Try both a complete old index and one being rebuilt. GitHub has changed b and added d.
  if (refused) inspect((db) => db.exec("DELETE FROM facts WHERE name = 'index'"));
  edit(t, repository, (copy) => {
    add("b.md", "# b\n\nfrom GitHub\n")(copy);
    add("d.md", "# d\n")(copy);
  });
  const unavailable = ["b.md", "c.md", "d.md"].map((path) => git(repository.at, "rev-parse", `main:${path}`));
  const begun = Promise.withResolvers();
  let pushing = false;
  let early;
  t.after(() => { github.answer = answer; });
  github.answer = async (request, url, body, json, response) => {
    if (!early && url.pathname.endsWith("/info/refs")) {
      early = desk.search({ note: "d.md" });
      await new Promise((done) => setTimeout(done, 1000));
    }
    if (unavailable.some((oid) => body.includes(`want ${oid}`))) return json({}, 503);
    if (url.pathname.endsWith("/git-receive-pack")) {
      pushing = true;
      begun.resolve(true);
      await new Promise((done) => setTimeout(done, 10_000));
      pushing = false;
      if (refused) return json({}, 503);
    }
    return answer(request, url, body, json, response);
  };
  await service.start();
  const sent = alarms(1);
  assert.ok(await Promise.race([begun.promise, sent]), "the first edit is being sent");
  const [saved, shared, ...found] = await Promise.all([
    desk.save({ note: "d.md", text: "Replacement" }),
    desk.call("space_share", { title: "Trip", notes: ["d.md"] }),
    early, desk.search({ note: "d.md" }), desk.search({ note: "unknown.md" }),
  ]);
  const during = pushing;
  github.answer = answer;
  await sent;
  assert.ok(during, "the unread notes answered before the first push finished");
  assert.match(saved.text, /^Nothing was changed\..*desk_search/);
  assert.match(shared.text, /^Nothing was shared\..*desk_search/);
  for (const { text } of found) assert.match(text, /Desk hasn't read it yet/);
  assert.doesNotMatch(found[2].text, /That note is there|there is no note/i);
  await retry(service, id);
  assert.equal(show("a.md"), "# a\n\ntapir");
  assert.equal(show("b.md"), "# b\n\nfrom GitHub\n\ntapir");
  for (const name of ["c", "d"]) assert.match((await desk.search({ note: `${name}.md` })).text, new RegExp(`# ${name}`));
});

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
