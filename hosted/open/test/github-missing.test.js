import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { connect, startService } from "./service.js";
import { retry } from "./alarms.js";
import { service, git, edit, add, big, lose, finds, within } from "./github.js";

test("a note that isn't read yet isn't called missing, nor the desk empty", { timeout: 200_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/unread", 5);
  repository.sends = 1;
  assert.match((await desk.save({ note: "nowhere.md", add: "- done" })).text, /there is no note called nowhere\.md here\. Desk is still reading the notes there/);
});

for (const refused of [false, true]) test(`two unread notes asked for by name don't wait for a push${refused ? " that is refused" : ""}`, { timeout: 200_000 }, async (t) => {
  const { desk, repository, id } = await big(t, refused ? "sam/refused" : "sam/accepted", 2, { files: 0 });
  const { github } = service;
  const { answer } = github;
  // Take the tree, but leave both tasks and the list unread.
  repository.sends = 1;
  assert.match((await desk.search({ words: "everywhere" })).text, /still reading 3 of/);
  const notes = ["track-0/task-0/task.md", "track-1/task-1/task.md"];
  const begun = Promise.withResolvers();
  let first = true;
  let pushing = false;
  let early;
  let downloads = 0;
  t.after(() => { github.answer = answer; });
  github.answer = async (request, url, body, json, response) => {
    if (!early && url.pathname.endsWith("/info/refs")) {
      // These searches queue while the save looks at GitHub, before it starts pushing.
      early = Promise.all(notes.map((note) => desk.search({ note })));
      await new Promise((done) => setTimeout(done, 1000));
    }
    if (url.pathname.endsWith("/git-upload-pack") && body.includes("command=fetch")) downloads += 1;
    if (url.pathname.endsWith("/git-receive-pack") && first) {
      first = false;
      pushing = true;
      begun.resolve();
      await new Promise((done) => setTimeout(done, 10_000));
      pushing = false;
      if (refused) return json({}, 503);
    }
    return answer(request, url, body, json, response);
  };
  const saving = desk.save({ title: "Meanwhile", text: "A capybara." });
  await within(20, begun.promise);
  repository.sends = Infinity;
  const found = await Promise.all(notes.map(async (note) => {
    const began = Date.now();
    const { text } = await desk.search({ note });
    return { text, ms: Date.now() - began, pushing };
  }));
  t.diagnostic(found.map(({ ms, pushing }) => `${ms} ms (${pushing ? "during" : "after"} push)`).join(", "));
  for (const { text } of await early) assert.match(text, /Desk hasn't read it yet/);
  assert.match((await desk.search({ words: "capybara" })).text, /A capybara/);
  assert.ok(pushing, "the earlier searches also answered during the push");
  const next = desk.save({ title: "Next", text: "A tapir." });
  assert.match((await saving).text, refused ? /isn't safely saved yet/ : /^Saved\./);
  assert.match((await next).text, /^Saved\./);
  github.answer = answer;
  for (const [n, { text, ms, pushing }] of found.entries()) {
    assert.match(text, new RegExp(`word${n} everywhere|Desk hasn't read it yet`));
    assert.doesNotMatch(text, /there is no note called/i);
    assert.ok(pushing && ms < 4_000, `search for ${notes[n]} took ${ms} ms`);
  }
  assert.equal(downloads, 0, "no fetch during the push or ahead of the waiting save");
  await retry(service, id);
  await finds(desk, "word0", "word1", "milk", "capybara");
  assert.match((await desk.save({ note: notes[0], add: "- done" })).text, /^Saved\./);
  assert.equal(git(repository.at, "show", `main:${notes[0]}`), "# Task 0\n\nword0 everywhere\n\n- done");
  assert.equal(git(repository.at, "grep", "-l", "capybara", "main").split("\n").length, 1);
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
  const { id, desk, repository } = await big(t, "sam/unreadable", 20, { size: 1000, files: 1 });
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
  await retry(service, id);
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
  const { desk: other } = await big(t, "sam/other-plan", 1, { files: 0 });
  const { desk, repository } = await big(t, "sam/plan", 16, { files: 0 });
  const note = "trips/plan.md";
  edit(t, repository, (copy) => {
    mkdirSync(join(copy, "trips"));
    add(note, "# Plan\n\nA caribou.\n")(copy);
  });
  const oid = git(repository.at, "rev-parse", `main:${note}`);
  const { github } = service;
  const { answer } = github;
  repository.sends = 1;
  // Make another desk fetch while this one has only one download left.
  const elsewhere = await other.search({ words: "word0" });
  const before = service.log().length;
  const initial = await desk.search({ words: "everywhere" });
  if (initial.isError) {
    // Wrangler can deliver the Worker log after the MCP response.
    await new Promise((done) => setTimeout(done, 750));
    t.diagnostic(service.log().slice(before));
  }
  assert.match(initial.text, /still reading 18/);
  assert.match(elsewhere.text, /word0 everywhere/);
  repository.sends = Infinity;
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
