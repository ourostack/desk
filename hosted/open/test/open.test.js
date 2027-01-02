import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browser, CLAUDE, client, connect, HERE, KEY, person, rpc, startService } from "./service.js";

let service;
before(async () => { service = await startService(); });
beforeEach(() => service.renew());
after(() => service?.close());

const counts = async (ours = 0) => Object.fromEntries((await service.rows(`SELECT name, sum(count) AS n FROM counts WHERE ours = ${ours} GROUP BY name`)).map(({ name, n }) => [name, n]));
const key = { title: "Spare key", text: "The spare key is with Jo at number 12." };

test("a designated test person gets a desk without adding real people or sending news", async () => {
  const people = () => service.rows("SELECT (SELECT count(*) FROM accounts WHERE ours = 0) + (SELECT coalesce(sum(count), 0) FROM counts WHERE ours = 0 AND name = 'desk_deleted') AS n");
  const before = await people();
  const news = await service.rows("SELECT * FROM news");
  const tester = await connect(service, person("designated@ours.example"));
  assert.match((await tester.search()).text, /desk is empty/);
  assert.deepEqual(await people(), before);
  assert.equal((await service.rows("SELECT count(*) AS n FROM accounts WHERE ours = 1"))[0].n, 1);
  await service.tick();
  assert.deepEqual(await service.rows("SELECT * FROM news"), news);
  assert.equal(service.ouro.newsAttempts.length, 0);
});

test("someone new signs in, saves, and finds it later from a new client", async () => {
  const sam = person();
  const first = await connect(service, sam);
  assert.match((await first.search()).text, /desk is empty/);
  const saved = await first.save(key);
  assert.match(saved.text, /^Saved\./);
  const later = await connect(service, sam);
  const found = await later.search({ words: "where is the house key" });
  assert.match(found.text, /with Jo at number 12/);
  assert.equal(found.note, saved.note);
  // Other words: no match, so the list of notes gets there.
  assert.match((await later.search({ words: "doorway" })).text, /No note has those words[\s\S]*Spare key/);
  const n = await counts();
  for (const name of ["sign_in_started", "signed_in_new", "desk_made", "connected", "first_save", "save", "search"]) assert.ok(n[name] >= 1, name);
});

test("what is saved is an ordinary commit in the desk's own repository", async () => {
  const sam = await connect(service, person());
  await sam.save({ title: "Répertoire: été", text: "Lisbon in May." });
  const at = join(service.store, "v3/artifacts");
  const repos = readdirSync(at, { recursive: true }).filter((name) => /(^|\/)HEAD$/.test(name)).map((name) => join(at, name, ".."));
  const files = repos.flatMap((repo) => {
    try { return execFileSync("git", ["-C", repo, "ls-tree", "-r", "--name-only", "main"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split("\n").map((file) => [repo, file]); } catch { return []; }
  });
  const [repo, file] = files.find(([, name]) => name.endsWith("/repertoire-ete.md"));
  assert.match(file, /^notes\/\d{4}-\d\d\/repertoire-ete\.md$/);
  assert.equal(execFileSync("git", ["-C", repo, "show", `main:${file}`]).toString(), "# Répertoire: été\n\nLisbon in May.\n");
  execFileSync("git", ["-C", repo, "fsck", "--strict"], { stdio: "ignore" });
});

test("a note is changed or forgotten only by someone who has read it as it is now", async () => {
  const sam = await connect(service, person());
  const { note, version } = await sam.save(key);
  const blind = await sam.save({ note, text: "Gone." });
  assert.ok(blind.isError && /needs its version/.test(blind.text));
  const changed = await sam.save({ note, version, text: "The spare key is with Pat." });
  assert.match(changed.text, /^Saved\./);
  const stale = await sam.save({ note, version, text: "The spare key is lost." });
  assert.ok(stale.isError && /with Pat/.test(stale.text));
  assert.equal(stale.version, changed.version);
  assert.match((await sam.save({ note, version: changed.version, forget: true })).text, /Removed[\s\S]*history/);
  assert.match((await sam.search({ words: "key" })).text, /desk is empty/);
  assert.ok((await sam.save({ note, version: changed.version, forget: true })).isError);
  assert.ok((await sam.save({ forget: true })).isError);
});

test("saving the same thing twice makes one note, and two chats at once lose nothing", async () => {
  const who = person();
  const [one, two] = [await connect(service, who), await connect(service, who)];
  await one.save(key);
  assert.match((await two.save(key)).text, /Already saved/);
  const results = await Promise.all(Array.from({ length: 8 }, (_, at) => (at % 2 ? one : two).save({ title: "Trip plan", text: `Idea number ${at}` })));
  assert.equal(new Set(results.map(({ note }) => note)).size, 8);
  assert.match((await one.search()).text, /all 9 notes/);
});

test("a new note with a made-up name is saved, and one that is there still needs its version", async () => {
  const sam = await connect(service, person());
  const made = await sam.save({ note: "tent pegs", title: "Tent pegs", text: "In the red toolbox." });
  assert.match(made.text, /^Saved as a new note, because none is called tent pegs\. .*nothing there changed/);
  assert.notEqual(made.note, "tent pegs");
  const untitled = await sam.save({ note: "locker number.md", text: "48." });
  assert.match((await sam.search({ note: untitled.note })).text, /# locker number\n/);
  assert.match((await sam.save({ note: "walnuts", title: "Nia is allergic to walnuts", about: "Nia" })).text, /put what they want remembered in text/);
  const { text, isError } = await sam.save({ note: made.note, title: "Tent pegs", text: "In the shed." });
  assert.ok(isError && /version/.test(text));
  const { result } = await rpc(service, sam.tokens.access_token, "tools/call", { name: "space_share", arguments: { title: "Camping", notes: [made.note] } });
  const shared = /- (camping-\S+?)\/(\S+?):/i.exec(result.content[0].text);
  assert.ok((await sam.save({ note: shared[2], space: "Camping", title: "Tent pegs", text: "In the shed." })).isError, "one that is there in the space they named is found too");
  assert.ok((await sam.save({ note: "gone", version: "1", title: "Tent pegs", text: "In the shed." })).isError);
  assert.match((await sam.search({ words: "pegs" })).text, /red toolbox/);
});

test("a refusal has its reason in words, and nothing an app could show in their place", async () => {
  const { tokens } = await connect(service, person());
  const { result } = await rpc(service, tokens.access_token, "tools/call", { name: "desk_save", arguments: { note: "tent pegs", title: "Tent pegs", about: "Tent pegs" } });
  assert.deepEqual([result.isError, result.structuredContent], [true, undefined]);
  assert.match(result.content[0].text, /\w+ \w+ \w+/);
});

test("nobody reaches another person's desk", async () => {
  const [sam, kit] = [await connect(service, person()), await connect(service, person())];
  const { note, version } = await sam.save({ title: "Diary", text: "Only for me: marmalade." });
  assert.match((await kit.search({ words: "marmalade" })).text, /desk is empty/);
  assert.ok((await kit.search({ note })).text.includes("empty"));
  assert.ok((await kit.save({ note, version, forget: true })).isError);
  // Extra inputs, such as someone's account, are refused.
  assert.ok((await kit.call("desk_search", { words: "marmalade", account: "someone" })).isError);
  assert.equal((await rpc(service, "made-up", "tools/list")).status, 401);
  assert.equal((await rpc(service, `${sam.tokens.access_token}x`, "tools/list")).status, 401);
  assert.match((await sam.search({ words: "marmalade" })).text, /Only for me/);
});

test("signing out everywhere or closing a desk works at once, for tokens and refreshes", async () => {
  const who = person("signed-out@example.com");
  const sam = await connect(service, who);
  assert.ok((await sam.app.refresh(sam.tokens.refresh_token)).access_token);
  await service.rows(`UPDATE accounts SET signed_out_at = ${Date.now()} WHERE id = (SELECT account FROM ways_in WHERE person = '${who.oid}')`);
  assert.equal((await rpc(service, sam.tokens.access_token, "tools/list")).status, 401);
  assert.equal((await sam.app.refresh(sam.tokens.refresh_token)).error, "invalid_grant");
  const again = await connect(service, who);
  assert.equal((await rpc(service, again.tokens.access_token, "tools/list")).status, 200);
  await service.rows(`UPDATE accounts SET closed = ${Date.now()} WHERE id = (SELECT account FROM ways_in WHERE person = '${who.oid}')`);
  assert.equal((await rpc(service, again.tokens.access_token, "tools/list")).status, 401);
  await assert.rejects(connect(service, who), /This desk is closed/);
});

test("the same person finds their notes from an app that isn't Claude, and is told which app is asking", async () => {
  const who = person();
  await (await connect(service, who)).save(key);
  const other = await connect(service, who, undefined, HERE);
  assert.match((await other.search({ words: "spare key" })).text, /Jo/);
  assert.ok(!(await other.save({ title: "Boiler", text: "Serviced in May." })).isError);
  assert.match((await (await connect(service, who, undefined, "https://chatgpt.com/connector/oauth/made-up_1")).search({ words: "boiler" })).text, /May/);
  const asks = async (redirect, someone) => {
    const web = browser(service);
    service.ouro.person = someone;
    const first = await web.visit((await client(service, redirect)).address);
    return first.html + (await web.press(first, "Continue")).html;
  };
  assert.match(await asks(HERE, who), /lets an app on this computer save[\s\S]*Connect this desk to an app on this computer\?[\s\S]*didn't just connect an app/);
  assert.match(await asks("https://vscode.dev/redirect", person()), /lets VS Code save[\s\S]*Make your desk[\s\S]*your own VS Code/);
  assert.doesNotMatch(await asks("https://vscode.dev/redirect", person()), /Claude/);
});

test("the front page tells someone on another app what to do, and sign-in agrees with it", async () => {
  const { html } = await browser(service).visit(service.url);
  assert.match(html, /<h2>Using another app\?<\/h2>/);
  const section = html.split("<h2>Using another app?</h2>")[1].split("<h2>")[0];
  assert.match(section, /Only Claude has been verified[\s\S]*<code>https?:[^<]+\/mcp<\/code>[\s\S]*ChatGPT[\s\S]*Business, Enterprise or Edu[\s\S]*VS Code/);
  assert.match(section, /trial stopped before the first chat: no signed-in Copilot model was available/);
  assert.match(section, /save and a find in separate chats have not been verified/);
  assert.doesNotMatch(section, /We've tried VS Code|We tried this with a small model/);
  assert.match(section, /Gemini, Perplexity[^.]*can't connect yet/);
  const lets = async (redirect) => !(await client(service, redirect)).address.includes("client_id=undefined");
  // The first is where ChatGPT sends a sign-in for a service like this one, which names itself in its answers.
  for (const redirect of ["https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/made-up_1", "https://vscode.dev/redirect", HERE]) assert.ok(await lets(redirect), redirect);
  // Perplexity's own, from its help page. Once sign-in lets it in, the front page has to say so.
  assert.ok(!(await lets("https://www.perplexity.ai/rest/connections/oauth_callback")));
});

test("a sign-in goes only to an app we know or to the person's own computer", async () => {
  const other = encodeURIComponent("https://claude.ai.example.com/api/mcp/auth_callback");
  assert.match((await client(service, decodeURIComponent(other))).address, /client_id=undefined/, "no such app can register");
  const { address } = await client(service);
  const page = await browser(service).visit(address.replace(/redirect_uri=[^&]+/, `redirect_uri=${other}`));
  assert.notEqual(page.status, 200);
  assert.doesNotMatch(page.html, /<form/);
});

test("a sign-in started in one browser can't be finished in another", async () => {
  const mine = browser(service);
  const page = await mine.visit((await client(service)).address);
  // Someone else's browser has the page's handle, and none of its cookies.
  const theirs = browser(service);
  assert.equal((await theirs.press(page, "Continue")).status, 400);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  // Someone else opens the address Ouro's sign-in would send me back to.
  service.ouro.person = person();
  const visits = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (address, init) => {
    if (String(address).startsWith(`${service.url}/callback`)) { visits.push(String(address)); return new Response("kept", { status: 200 }); }
    return real(address, init);
  };
  try { await mine.press(page, "Continue"); } finally { globalThis.fetch = real; }
  assert.equal((await theirs.visit(visits[0])).status, 400);
  assert.match((await mine.visit(visits[0])).html, /Make your desk/);
  assert.equal((await mine.visit(visits[0])).status, 400, "it works once");
});

test("a sign-in token that isn't ours, or is for another sign-in, opens nothing", async () => {
  const attempt = async () => {
    const web = browser(service);
    service.ouro.person = person();
    return web.press(await web.visit((await client(service)).address), "Continue");
  };
  for (const wrong of [{ nonce: "another" }, { tid: "00000000-0000-4000-8000-00000000000f" }, { oid: "" }]) {
    service.ouro.wrong = wrong;
    assert.match((await attempt()).html, /couldn't confirm that sign-in/, JSON.stringify(wrong));
  }
  service.ouro.wrong = {};
  service.ouro.forged = true;
  assert.match((await attempt()).html, /couldn't confirm that sign-in/);
  service.ouro.forged = false;
  assert.match((await attempt()).html, /Make your desk/);
  assert.equal(service.ouro.asked.prompt, "create");
  assert.equal(service.ouro.asked.code_challenge_method, "S256");
});

test("the same address by another way in is told about its desk, and gets neither it nor a second one", async () => {
  const mail = person("two-ways@example.com");
  await (await connect(service, mail)).save(key);
  const web = browser(service);
  service.ouro.person = person("Two-Ways@example.com");
  const page = await web.press(await web.visit((await client(service)).address), "Continue");
  assert.match(page.html, /You already have a desk/);
  service.ouro.person = mail;
  const back = await web.press(await web.press(page, "Sign in the other way"), "Connect");
  assert.equal(`${back.left.origin}${back.left.pathname}`, CLAUDE);
  // Skipping the page doesn't help: the form without its button makes nothing.
  service.ouro.person = person("two-ways@example.com");
  const other = await web.press(await web.visit((await client(service)).address), "Continue");
  const [, action] = /action="([^"]+)"/.exec(other.html);
  assert.equal((await web.visit(`${service.url}${action}`, { method: "POST", body: new URLSearchParams({ x: "1" }) })).status, 400);
});

test("desks that save at the same moment don't get in each other's way", async () => {
  const desks = [];
  for (let one = 0; one < 6; one += 1) desks.push(await connect(service, person()));
  for (let round = 1; round <= 5; round += 1) {
    const said = await Promise.all(desks.map((desk) => desk.save({ title: `Round ${round}`, text: "Blue." })));
    assert.deepEqual(said.filter(({ isError }) => isError).map(({ text }) => text), [], `round ${round}`);
  }
});

test("saying no goes back to Claude with nothing connected", async () => {
  const web = browser(service);
  const { left } = await web.press(await web.visit((await client(service)).address), "Not now");
  assert.equal(left.searchParams.get("error"), "access_denied");
  assert.equal(left.searchParams.get("code"), null);
});

test("news is a number, once each, sent again until it arrives, and never about our own people", async () => {
  const ownPeople = (await service.rows("SELECT count(*) AS n FROM accounts WHERE ours = 1"))[0].n;
  for (let one = 0; one < 2; one += 1) await (await connect(service, person())).save(key);
  const quiet = await connect(service, person("tester@ours.example"));
  await quiet.save(key);
  assert.equal((await service.rows("SELECT count(*) AS n FROM accounts WHERE ours = 1"))[0].n, ownPeople + 1);
  assert.equal((await counts(1)).first_save, 1);
  service.ouro.newsDown = true;
  await service.tick();
  assert.equal(service.ouro.news.length, 0);
  service.ouro.newsDown = false;
  await service.tick();
  await service.tick();
  // Someone who signed up and then deleted their desk still signed up.
  const strangers = (await counts()).desk_made;
  assert.deepEqual(service.ouro.news.map(({ event, number }) => [event, number]), [[`${strangers} people have signed up`, strangers]]);
  assert.equal(service.ouro.news[0].delivery, (await service.rows("SELECT delivery FROM news WHERE what = 'people'"))[0].delivery);
  assert.deepEqual(Object.keys(service.ouro.news[0]).sort(), ["delivery", "event", "number", "what"]);
});

test("when Ouro's sign-in is down, people connected already keep their desks, new ones are told plainly, and Slugger hears", async () => {
  const sam = await connect(service, person());
  await sam.save(key);
  const [web, late] = [browser(service), browser(service)];
  service.ouro.person = person();
  const asked = await web.visit((await client(service)).address);
  const halfway = await late.press(await late.visit((await client(service)).address), "Continue");
  service.ouro.down = true;
  try {
    const page = await web.press(asked, "Continue");
    assert.equal(page.status, 503);
    assert.match(page.html, /Signing in isn.*?t working right now[\s\S]*it still works there/);
    assert.equal((await late.press(halfway, "I already have one")).status, 503);
    assert.match((await sam.search({ words: "spare key" })).text, /with Jo/);
    const fresh = await sam.app.refresh(sam.tokens.refresh_token);
    assert.equal(fresh.status, 200);
    assert.equal((await rpc(service, fresh.access_token, "tools/list")).status, 200);
    assert.equal((await web.visit((await client(service)).address).then((again) => web.press(again, "Continue"))).status, 503);
  } finally {
    service.ouro.down = false;
  }
  await service.tick();
  assert.match(service.ouro.news.find(({ what }) => what === "sign_in_down").event, /did not answer 3 times today/);
});

test("Slugger hears when people keep going to sign in and none come back, until someone does", async () => {
  const { address } = await client(service);
  const news = async () => (await service.tick(), service.ouro.news.find(({ what }) => what === "sign_in_unfinished"));
  const stuck = async (times) => {
    service.ouro.stuck = true;
    for (let time = 0; time < times; time += 1) {
      const web = browser(service);
      assert.match((await web.press(await web.visit(address), "Continue")).html, /Microsoft's own page/);
    }
    service.ouro.stuck = false;
  };
  await connect(service, person());
  await stuck(5);
  await connect(service, person());
  await stuck(2);
  // A scanner trying addresses isn't someone signing in. A person who opens the same pages is.
  const pages = ["/account", "/spaces/trip-1", "/github"].map((path) => service.url + path);
  for (const page of [...pages, ...pages]) assert.equal((await fetch(page, { redirect: "manual" })).status, 303, page);
  assert.equal((await fetch(pages[0], { method: "POST", redirect: "manual" })).status, 303);
  service.ouro.stuck = true;
  for (const page of pages) assert.match((await browser(service).visit(page)).html, /Microsoft's own page/, page);
  service.ouro.stuck = false;
  assert.equal(await news(), undefined);
  await stuck(1);
  assert.equal((await news()).event, "6 sign-ins in a row were started and none finished");
});

test("the database never holds a note or an address", async () => {
  const sam = await connect(service, person("findable@example.com"));
  await sam.save({ title: "Findable", text: "zanzibar" });
  for (const { name } of await service.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%\\_%' ESCAPE '\\' OR name = 'ways_in'")) {
    assert.doesNotMatch(JSON.stringify(await service.rows(`SELECT * FROM ${name}`)), /findable|zanzibar|@example/i, name);
  }
});

test("someone back after a day and a week is counted once for each", async () => {
  const who = person();
  await connect(service, who);
  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  await service.rows(`UPDATE accounts SET created = '${ago(8)}', last = '${ago(8)}' WHERE id = (SELECT account FROM ways_in WHERE person = '${who.oid}')`);
  const again = await connect(service, who);
  await again.search();
  await again.search();
  const { back_after_1: one, back_after_7: seven, back_after_30: thirty } = await counts();
  assert.deepEqual([one, seven, thirty], [1, 1, undefined]);
});

test("a damaged desk mends itself from its repository, and a lost one comes back", async () => {
  const who = person();
  const sam = await connect(service, who);
  for (let at = 0; at < 6; at += 1) await sam.save({ title: `Plan ${at}`, text: `quokka ${at}` });
  await service.stop();
  const lose = () => service.damage("quokka", (db) => db.exec("DELETE FROM files WHERE path LIKE '/git/objects/%'"));
  lose();
  await service.start();
  assert.match((await sam.search({ words: "quokka" })).text, /quokka \d/);
  await service.stop();
  service.damage("quokka", (db) => assert.ok(db.prepare("SELECT count(*) AS n FROM files WHERE path LIKE '/git/objects/%'").get().n > 6, "a search mends it too"));
  lose();
  await service.start();
  assert.match((await sam.save({ title: "After", text: "quokka after the damage" })).text, /^Saved\./);
  await service.stop();
  service.damage("quokka", (db) => db.exec("DELETE FROM files; DELETE FROM facts WHERE name <> 'name'; DELETE FROM notes; INSERT INTO words (words) VALUES ('delete-all')"));
  await service.start();
  const list = (await sam.search()).text;
  assert.match(list, /all 7 notes/);
  assert.match((await sam.search({ words: "quokka after" })).text, /after the damage/);
  assert.match((await sam.save({ title: "Later", text: "still works" })).text, /^Saved\./);
});

test("a desk indexed by an earlier version of Desk is indexed again", async () => {
  const sam = await connect(service, person());
  await sam.save({ title: "Ferry", text: "The numbat sails at nine." });
  await service.stop();
  service.damage("numbat", (db) => db.exec("DELETE FROM facts WHERE name = 'index'; INSERT INTO words (words) VALUES ('delete-all'); UPDATE notes SET body = 'numbat, as an earlier version read it'"));
  await service.start();
  assert.match((await sam.search({ words: "numbat" })).text, /sails at nine/);
});

test("a desk made before notes could have a status or top lines opens, finds its notes and saves", async () => {
  const sam = await connect(service, person());
  const { note } = await sam.save({ title: "Tide", text: "The kinkajou crosses at noon." });
  await service.stop();
  service.damage("kinkajou", (db) => db.exec(`DELETE FROM facts WHERE name IN ('index', 'credited', 'ours'); DROP TABLE words; DROP TABLE notes; DROP TABLE changes; DROP TABLE saved;
    CREATE TABLE notes (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL, version TEXT NOT NULL);
    CREATE VIRTUAL TABLE words USING fts5(title, body, content='notes', content_rowid='id', tokenize='porter unicode61')`));
  await service.start();
  assert.match((await sam.search({ words: "kinkajou" })).text, /crosses at noon/);
  assert.match((await sam.save({ note, add: "Not on Sundays.", status: "open" })).text, /^Saved\./);
  assert.match((await sam.search({ status: "open" })).text, /Tide/);
});

test("a desk put back to an earlier day takes what its repository has, and keeps what is new", async () => {
  const sam = await connect(service, person());
  const trip = await sam.save({ title: "Trip", text: "Pack the axolotl." });
  await service.stop();
  const putBack = service.keepStores();
  await service.start();
  await sam.save({ note: trip.note, version: trip.version, text: "Pack the axolotl and a towel." });
  await sam.save({ title: "Later", text: "Saved after the copy was taken." });
  await service.stop();
  putBack();
  await service.start();
  // A desk that hasn't been told what its repository has can only find out when it sends.
  await service.rows("UPDATE accounts SET sent = NULL");
  const old = await sam.search({ words: "axolotl" });
  const both = await sam.save({ note: old.note, version: old.version, text: "Pack the axolotl and a hat." });
  assert.match(both.text, /^Saved\./);
  assert.notEqual(both.note, trip.note, "the note changed in both places is kept twice");
  const found = (await sam.search({ words: "axolotl later" })).text;
  for (const words of ["and a towel", "and a hat", "after the copy was taken"]) assert.ok(found.includes(words), words);
  assert.match((await sam.save({ title: "Next", text: "Goes on as before." })).text, /^Saved\./);
  assert.match((await sam.search()).text, /all 4 notes/);
});

test("a desk put back to an earlier day finds what was saved since, before it answers", async () => {
  const sam = await connect(service, person());
  const gone = await sam.save({ title: "Gone", text: "Forget the dugong." });
  await service.stop();
  const putBack = service.keepStores();
  await service.start();
  await sam.save({ note: gone.note, version: gone.version, forget: true });
  await sam.save({ title: "Newer", text: "Saved later." });
  await service.stop();
  let newer;
  service.damage("Saved later.", (db) => { newer = db.prepare("SELECT * FROM files WHERE path LIKE '/git/objects/%'").all(); });
  putBack();
  // Taking the repository's again was stopped after its commits arrived, and before the desk was changed to them.
  service.damage("dugong", (db) => { for (const { path, part, folder, data } of newer) db.prepare("INSERT OR IGNORE INTO files VALUES (?, ?, ?, ?)").run(path, part, folder, data); });
  await service.start();
  assert.match((await sam.search()).text, /one note:\n- \S+: Newer/);
});

test("putting a desk right can be interrupted anywhere, and loses nothing", async () => {
  const sam = await connect(service, person());
  await sam.save({ title: "One", text: "quoll one" });
  await sam.save({ title: "Two", text: "quoll two" });
  await service.stop();
  // As left by a stop just after the repository's own commits came back, by a Desk from before each save kept its own commit.
  service.damage("quoll", (db) => db.exec("ALTER TABLE changes DROP COLUMN made; CREATE TABLE carried (path TEXT PRIMARY KEY, was TEXT, content TEXT); INSERT INTO carried VALUES ('notes/2026-01/three.md', NULL, '# Three\n\nquoll three\n'), ('notes/2026-01/three-2.md', NULL, '# Other\n\nquoll four\n'); UPDATE facts SET value = NULL WHERE name = 'open'"));
  // And what two people added to a note that has other text by now.
  service.damage("quoll", (db) => {
    const { name: path } = db.prepare("SELECT name FROM notes WHERE body LIKE '%quoll one%'").get();
    db.prepare("INSERT INTO carried VALUES (?, 'what it was', 'an older text with both')").run(path);
    for (const [name, add] of [["Jo", "- jam"], ["Sam", "- eggs"]]) db.prepare("INSERT INTO changes (path, name, change, at) VALUES (?, ?, ?, ?)").run(path, name, JSON.stringify({ add }), Date.now());
  });
  await service.start();
  const { text } = await sam.search();
  assert.match(text, /all 4 notes/);
  const month = new Date().toISOString().slice(0, 7);
  const one = (await sam.search({ note: `${month}/one` })).text;
  assert.match(one, /quoll one\n+- jam\n- eggs/);
  await sam.save({ title: "Five", text: "quoll five" });
  assert.doesNotMatch((await sam.search()).text, /isn't safely saved/);
});

test("notes are found in writing without spaces, and by a name typed either way", async () => {
  const sam = await connect(service, person());
  await sam.save({ title: "备用钥匙", text: "备用钥匙在小王家" });
  assert.match((await sam.search({ words: "钥匙在哪里" })).text, /小王家/);
  await sam.save({ title: "哪里", text: "哪里 都好" });
  assert.match((await sam.search({ words: "钥匙 哪里" })).text, /小王家/);
  const { note, version } = await sam.save({ title: "여분 열쇠", text: "열쇠는 민수에게 있다" });
  assert.equal(note, note.normalize("NFC"));
  assert.match((await sam.save({ note: note.normalize("NFD"), version, forget: true })).text, /^Removed/);
});

test("a note's title is the one it was given", async () => {
  const sam = await connect(service, person());
  const { note, version } = await sam.save({ title: "Spare key", text: "# Keys\nWith Jo." });
  assert.match((await sam.search({ note })).text, /# Spare key\n\n# Keys/);
  await sam.save({ note, version, title: "House key", text: "# Spare key\n\nWith Pat." });
  assert.match((await sam.search({ note })).text, /# House key\n\nWith Pat\./);
});

test("a save the repository didn't take is not called saved, and is sent later", async () => {
  const sam = await connect(service, person());
  await sam.save(key);
  const at = join(service.store, "v3/artifacts");
  const folders = [at, ...readdirSync(at, { recursive: true, withFileTypes: true }).filter((one) => one.isDirectory()).map((one) => join(one.parentPath, one.name))];
  for (const folder of folders) chmodSync(folder, 0o500);
  const late = await sam.save({ title: "Late", text: "wombat" }).finally(() => { for (const folder of folders) chmodSync(folder, 0o700); });
  assert.ok(late.isError && /isn't safely saved yet/.test(late.text), late.text);
  assert.match((await sam.search({ words: "wombat" })).text, /isn't safely saved yet/);
  // Asking again sends it.
  assert.match((await sam.save({ title: "Late", text: "wombat" })).text, /^Already saved/);
  assert.doesNotMatch((await sam.search({ words: "wombat" })).text, /isn't safely saved yet/);
  assert.equal((await counts()).save_waiting, 1);
});

test("a repository that lost everything gets all of it again with the next save", async () => {
  const sam = await connect(service, person());
  await sam.save({ title: "Kept", text: "an okapi" });
  const at = join(service.store, "v3/artifacts");
  const git = (repo, ...command) => { try { return execFileSync("git", ["-C", repo, ...command], { stdio: ["ignore", "pipe", "ignore"] }).toString(); } catch { return ""; } };
  const repo = readdirSync(at, { recursive: true }).filter((name) => /(^|\/)HEAD$/.test(name)).map((name) => join(at, name, "..")).find((one) => /okapi/.test(git(one, "grep", "okapi", "main")));
  git(repo, "update-ref", "-d", "refs/heads/main");
  const next = await sam.save({ title: "Next", text: "a tapir" });
  assert.match(next.text, /^Saved\./);
  assert.match(git(repo, "grep", "-h", "-E", "okapi|tapir", "main"), /okapi[\s\S]*tapir|tapir[\s\S]*okapi/);
  assert.equal(git(repo, "rev-list", "--count", "main").trim(), "2");
});

test("a twenty-first new desk from one network in a day is refused, and people with desks still get in", async () => {
  const [known, office] = [person(), "192.0.2.1"];
  await connect(service, known, office);
  // Tomorrow's count is filled too, so midnight UTC passing before the next sign-in changes nothing.
  const days = [0, 1].map((ahead) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10));
  const keys = days.map((day) => createHmac("sha256", KEY).update(`network ${office} ${day}`).digest("hex"));
  await service.rows(`INSERT OR REPLACE INTO limits VALUES ${keys.map((key) => `('${key}', 20, ${Date.now() + 2 * 86_400_000})`).join(", ")}`);
  await assert.rejects(connect(service, person(), office), /Too many new desks today/);
  await connect(service, known, office);
  await connect(service, person());
});

test("before opening, only our own people can make a desk", async () => {
  const closed = await startService({ signUps: "ours" });
  try {
    await assert.rejects(connect(closed, person()), /open yet/);
    await (await connect(closed, person("maker@ours.example"))).save(key);
    assert.equal((await closed.rows("SELECT count(*) AS n FROM accounts"))[0].n, 1);
  } finally {
    await closed.close();
  }
});

test("the tools Claude sees are the generated ones, and match their declarations", async () => {
  const sam = await connect(service, person());
  const { result } = await rpc(service, sam.tokens.access_token, "tools/list");
  const generated = new URL("../src/generated/", import.meta.url);
  assert.deepEqual(result.tools, JSON.parse(readFileSync(new URL("mcp.json", generated))).tools);
  const fresh = mkdtempSync(join(tmpdir(), "desk-actions-"));
  try {
    execFileSync(process.execPath, ["../../plugins/desk/mcp/src/lib/ouro-actions/ouro-actions.mts", "generate", "src/desk.actions.mts", fresh, "--targets", "mcp,actions"], { cwd: new URL("..", import.meta.url), stdio: "ignore" });
    for (const name of ["mcp.json", "actions.json"]) assert.equal(readFileSync(join(fresh, name), "utf8"), readFileSync(new URL(name, generated), "utf8"));
  } finally {
    rmSync(fresh, { recursive: true });
  }
});

test("the privacy notice and the terms open for anyone, and every page and the button that makes a desk lead there", async () => {
  for (const [at, title] of [["/privacy", "Privacy at Desk"], ["/terms", "Terms for Desk"]]) {
    const page = await fetch(`${service.url}${at}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), new RegExp(`<h1>${title}</h1>`));
  }
  for (const at of ["/", "/privacy", "/nothing"]) {
    const html = await (await fetch(`${service.url}${at}`)).text();
    for (const link of ["/privacy", "/terms"]) assert.ok(html.includes(`href="${link}" target="_blank"`), `${at} has no link to ${link}`);
  }
  const web = browser(service);
  service.ouro.person = person();
  const make = await web.press(await web.visit((await client(service)).address), "Continue");
  assert.match(make.html, /you agree to <a href="\/terms"[\s\S]*>Make my desk</);
});
