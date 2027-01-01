import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { indexed } from "./alarms.js";
import { service, git, open, edit, add, staleMove, big, lose, loseAll, since, factsOf, finds, downloaded } from "./github.js";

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
  // The current repository must still be offered beyond the picker's ten smallest candidates.
  for (let n = 0; n < 12; n += 1) service.github.make(`sam/smaller-${n}`);
  service.github.make("sam/other");
  const { html: both } = await web.visit(`${service.url}/github`);
  assert.ok(both.includes("Use sam/grown") && !both.includes("Use sam/other"), "of both, only the one it is in can have it");
  assert.doesNotMatch(both, /Use sam\/smaller-/);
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
  const { id, desk, repository } = await big(t, "sam/many-notes", 50, { size: 1000, files: 1 });
  edit(t, repository, (copy) => { mkdirSync(join(copy, "long")); for (let n = 0; n < 80; n += 1) add(`long/${n}.md`, `# Long ${n}\n\nlong${n}\n${"some words more ".repeat(56_000)}\n`)(copy); });
  const early = (await desk.search({ words: "everywhere" })).text;
  const left = Number(/Desk is still reading (\d+) of the notes on their desk, so/.exec(early)?.[1]);
  assert.ok(left > 0 && left < 131, `${left} were left after the first answer`);
  const { text } = await desk.save({ title: "Meanwhile", text: "A capybara." });
  assert.match(text, /^Saved\./);
  assert.equal((await desk.search({ words: "capybara" })).text.match(/# Meanwhile/g)?.length, 1, "what was just saved is found, once");
  await indexed(service, id, 15_000);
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
