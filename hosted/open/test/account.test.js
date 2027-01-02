import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FULL } from "../src/repo.js";
import { zip } from "../src/zip.js";
import { browser, client, connect, person, rpc, startService } from "./service.js";

let service;
before(async () => { service = await startService(); });
after(() => service?.close());

/** A browser where `who` is on their account page. */
async function open(who) {
  const web = browser(service);
  service.ouro.person = who;
  return { web, page: await web.visit(`${service.url}/account`) };
}
/** Presses "Add a way to sign in" and signs in as `other`, then once more as `who`, as they already do. */
async function adding(web, page, who, other) {
  service.ouro.person = other;
  const now = await web.press(page, "Add a way to sign in");
  if (!/One more step/.test(now.html)) return now;
  service.ouro.person = who;
  const asked = await web.press(now, "Continue");
  return asked.html.includes("Add it") ? web.press(asked, "Add it") : asked;
}
const folder = (t) => {
  const at = mkdtempSync(join(tmpdir(), "desk-zip-"));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  return at;
};
const run = (at, ...command) => execFileSync(command[0], command.slice(1), { cwd: at, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1e8 }).toString();

async function download(t, who, ...paths) {
  const { web, page } = await open(who);
  assert.match(page.html, /You have one way to sign in/);
  service.ouro.person = who;
  const ready = await web.press(page, "Download a copy");
  const file = new URL(/href="(\/account\/desk\.zip[^"]+)"/.exec(ready.html)[1].replaceAll("&amp;", "&"), service.url);
  const response = await fetch(file, { headers: { cookie: [...web.cookies].map((one) => one.join("=")).join("; ") } });
  assert.match(response.headers.get("content-disposition"), /Desk\.zip/);
  const at = folder(t);
  writeFileSync(join(at, "desk.zip"), Buffer.from(await response.arrayBuffer()));
  run(at, "unzip", "-q", "desk.zip", ...paths);
  return { at, file, web };
}

test("a downloaded desk has every note as a file, and its whole history as a Git repository", async (t) => {
  const who = person();
  const sam = await connect(service, who);
  const first = await sam.save({ title: "Répertoire", text: "Lisbon in May." });
  await sam.save({ note: first.note, version: first.version, text: "Lisbon in June." });
  const { at, file, web } = await download(t, who);
  assert.equal(readFileSync(join(at, "Desk/notes", `${first.note}.md`), "utf8"), "# Répertoire\n\nLisbon in June.\n");
  run(at, "git", "clone", "-q", "Desk/history.git", "again");
  assert.equal(run(join(at, "again"), "git", "log", "--format=%s").trim().split("\n").length, 2);
  assert.match(run(join(at, "again"), "git", "show", `HEAD~1:notes/${first.note}.md`), /Lisbon in May/);
  assert.equal(run(join(at, "again"), "git", "fsck", "--full").trim(), "");
  assert.equal((await fetch(file, { redirect: "manual" })).status, 303, "nobody else gets it");
  const late = new URL(file);
  late.searchParams.set("at", Number(late.searchParams.get("at")) + 1);
  for (const other of [late, `${service.url}/account/desk.zip`]) assert.match((await web.visit(other)).html, /This download has run out/);
});

test("a desk full of old folder listings makes room on the next save and downloads every version", async (t) => {
  const who = person();
  const sam = await connect(service, who);
  const saves = [];
  for (let batch = 0; batch < 8; batch += 1) {
    const next = await Promise.all(Array.from({ length: 50 }, (_, i) => {
      const n = batch * 50 + i;
      const title = Array.from({ length: 60 }, (_, j) => String.fromCodePoint(0x4e00 + ((n * 7919 + j * (n + 241)) % 20_000))).join("");
      return sam.save({ title, text: `Orchard ${n}`, folder: "notes/2027-01" });
    }));
    for (const saved of next) assert.match(saved.text, /^Saved\./);
    saves.push(...next);
  }
  const history = async () => join((await download(t, who, "Desk/history.git/*")).at, "Desk/history.git");
  const before = await history();
  const head = run(before, "git", "--git-dir=.", "rev-parse", "HEAD").trim();
  // Put back the old loose files from the download, then fill the remaining space.
  await service.stop();
  try {
    service.damage("Orchard 0", (db) => {
      const used = () => db.prepare("SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size").get().bytes;
      const compact = used();
      assert.ok(compact < 3_000_000, `400 short notes with long UTF-8 names used ${compact} bytes`);
      for (const { path } of db.prepare("SELECT path FROM files WHERE typeof(data) = 'text'").all()) {
        db.prepare("UPDATE files SET data = ? WHERE path = ?").run(readFileSync(join(before, path.slice("/git/".length))), path);
      }
      db.exec("DELETE FROM pieces");
      assert.ok(used() > compact + 500_000, "the repeated listings used at least half a megabyte more");
      for (let part = 0; used() < FULL; part += 1) db.prepare("INSERT INTO files VALUES ('/full', ?, '', zeroblob(?))").run(part, Math.min(1_000_000, FULL - used()));
    });
  } finally {
    await service.start();
  }
  const old = saves[170];
  const changed = await sam.save({ note: old.note, version: old.version, text: "The pears are ripe." });
  assert.match(changed.text, /^Saved\./);
  assert.match((await sam.search({ note: old.note })).text, /The pears are ripe/);
  const after = await history();
  const git = (...args) => run(after, "git", "--git-dir=.", ...args).trim();
  assert.equal(git("rev-parse", "HEAD^"), head);
  assert.equal(git("rev-list", "--count", "HEAD"), "401");
  assert.match(git("show", `HEAD^:notes/${old.note}.md`), /Orchard 170/);
  assert.match(git("show", `HEAD:notes/${old.note}.md`), /The pears are ripe/);
  assert.equal(git("fsck", "--strict"), "");
});

test("a zip can hold more files than the old format counts", async (t) => {
  const at = folder(t);
  function* many() { for (let one = 0; one < 70_000; one += 1) yield [`${one % 100}/${one}`, String(one)]; }
  writeFileSync(join(at, "many.zip"), Buffer.from(await new Response(zip(many())).arrayBuffer()));
  assert.match(run(at, "unzip", "-tq", "many.zip"), /No errors detected/);
  run(at, "unzip", "-q", "many.zip", "99/*");
  assert.equal(readdirSync(join(at, "99")).length, 700);
  assert.equal(readFileSync(join(at, "99/69999"), "utf8"), "69999");
});

test("a second way in opens the same desk, and never one that is someone else's", async () => {
  const [mail, apple, kit] = [person(), person(), person()];
  const sam = await connect(service, mail);
  await sam.save({ title: "Spare key", text: "With Jo." });
  await connect(service, kit);
  const add = async (who) => {
    const { web, page } = await open(mail);
    return adding(web, page, mail, who);
  };
  assert.match((await add(mail)).html, /You already sign in that way/);
  assert.match((await add(kit)).html, /That opens another desk/);
  assert.match((await add({ ...person(), email: kit.email })).html, /That opens another desk/, "nor one with that address");
  assert.match((await add(apple)).html, /That way opens this desk too now[\s\S]*You have 2 ways to sign in/);
  assert.match((await (await connect(service, apple)).search({ words: "spare key" })).text, /With Jo/);
  assert.doesNotMatch((await (await connect(service, kit)).search()).text, /Spare key/);
});

test("adding a way in needs the browser that asked for it to still be signed in", async () => {
  const [sam, eve] = [person(), person()];
  await connect(service, sam);
  const { web, page } = await open(sam);
  web.cookies.delete("__Host-desk-person");
  service.ouro.person = eve;
  const first = await web.press(page, "Add a way to sign in");
  assert.match(first.html, /Sign in the way you already do/);
  // Signing in the new way after all doesn't quietly make a second desk.
  assert.match((await web.press(first, "Sign in")).html, /This opens no desk yet[\s\S]*Sign in another way/);
});

test("a lost way in can be removed by signing in with the one to keep", async () => {
  const [mail, apple] = [person(), person()];
  await (await connect(service, mail)).save({ title: "Spare key", text: "With Jo." });
  const { web, page } = await open(mail);
  assert.doesNotMatch(page.html, /Keep only one/);
  service.ouro.person = apple;
  const wrong = await web.press(await web.press(page, "Add a way to sign in"), "Continue");
  assert.match(wrong.html, /That doesn.*t open this desk/);
  service.ouro.person = mail;
  const add = await web.press(wrong, "Continue");
  const both = await web.press(add, "Add it");
  assert.match((await web.press(add, "Add it")).html, /That way opens this desk too now/, "pressing twice adds it once");
  service.ouro.person = person();
  assert.match((await web.press(both, "Keep only one")).html, /nothing changed/);
  assert.match((await web.visit(`${service.url}/account`)).html, /You have 2 ways/);
  service.ouro.person = mail;
  const ask = await web.press(both, "Keep only one");
  assert.ok(ask.html.includes(mail.email));
  assert.match((await web.press(ask, "Keep only this one")).html, /Only the way you just used signs in here[\s\S]*You have one way to sign in/);
  assert.match((await (await connect(service, mail)).search({ words: "key" })).text, /With Jo/);
  const leaving = async () => (await service.rows(`SELECT person FROM leaving WHERE person = '${apple.oid}'`)).length;
  assert.equal(await leaving(), 1);
  await service.rows(`INSERT INTO kept VALUES ('${apple.oid}', 1)`);
  assert.match((await (await connect(service, apple)).search()).text, /desk is empty/);
  assert.equal(await leaving(), 0, "a sign-in that opens a desk again is not deleted");
  assert.deepEqual(await service.rows("SELECT * FROM kept"), []);
});

test("a copy that can't be finished fails, and says it has ended", async () => {
  let ended = 0;
  function* broken() { yield ["a", "a"]; throw new Error("gone"); }
  await assert.rejects(new Response(zip(broken(), () => { ended += 1; })).arrayBuffer(), /gone/);
  function* endless() { for (;;) yield ["a", "a"]; }
  await zip(endless(), () => { ended += 1; }).cancel();
  assert.equal(ended, 2);
  // Given up while a file is being read, which then fails too: still one ending.
  let fail;
  const slow = zip((async function* () { await new Promise((_, no) => { fail = no; }); })(), () => { ended += 1; }).getReader({ mode: "byob" });
  const reading = slow.read(new Uint8Array(8)).catch(() => {});
  await new Promise(setImmediate);
  await slow.cancel();
  fail(new Error("gone"));
  await reading;
  await new Promise(setImmediate);
  assert.equal(ended, 3);
});

test("a page left signed in lets nobody else take the desk or delete it", async () => {
  const [who, next] = [person(), person()];
  const sam = await connect(service, who);
  const { web, page } = await open(who);
  assert.match((await adding(web, page, next, next)).html, /doesn.*t open this desk[\s\S]*nothing changed/);
  service.ouro.person = next;
  // The button for this only shows when there are two ways in, but anyone can send what it sends.
  const keep = () => web.visit(`${service.url}/account`, { method: "POST", body: new URLSearchParams({ one: "1" }), headers: { origin: service.url } });
  assert.match((await keep()).html, /nothing changed/);
  assert.match((await web.press(page, "Delete my desk")).html, /nothing changed/);
  // Microsoft may answer with the right person, who never signed in again.
  assert.match((await web.press(page, "Download a copy")).html, /nothing changed/);
  service.ouro.person = who;
  service.ouro.wrong = { auth_time: Math.floor(Date.now() / 1000) - 60 };
  assert.match((await web.press(page, "Delete my desk")).html, /confirm that sign-in/);
  await service.tick();
  assert.ok(service.ouro.news.some(({ event }) => /refused as too old, even after asking again/.test(event)), "and Slugger hears");
  service.ouro.wrong = {};
  // Someone presses a button and leaves Microsoft's page waiting. The owner signs in there, and is asked.
  assert.match((await web.press(page, "Delete my desk")).html, /Delete your desk\?/);
  service.ouro.person = next;
  const waiting = await web.press(page, "Add a way to sign in");
  service.ouro.person = who;
  const asked = await web.press(waiting, "Continue");
  assert.match(asked.html, /Add this way in/);
  assert.ok(asked.html.includes(next.email), "it names who could open the desk");
  // The page's button does what the page said, and not something else.
  const yes = Object.fromEntries([...asked.html.matchAll(/name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value.replaceAll("&quot;", '"')]));
  const send = (fields) => web.visit(`${service.url}/account`, { method: "POST", body: new URLSearchParams({ ...yes, ...fields }), headers: { origin: service.url } });
  for (const other of [{ step: "delete" }, { step: "keep" }, { way: "{}" }, { at: String(Number(yes.at) + 1) }, { at: "" }]) assert.match((await send(other)).html, /That took a while/);
  assert.equal((await rpc(service, sam.tokens.access_token, "tools/list")).status, 200);
  assert.match((await web.visit(`${service.url}/account`)).html, /You have one way/);
  service.ouro.person = next;
  assert.match((await web.press(page, "Sign out here")).html, /signed out here/);
  assert.match((await web.visit(`${service.url}/account`)).html, /This opens no desk yet/, "whoever is next signs in as themselves");
  assert.equal((await rpc(service, sam.tokens.access_token, "tools/list")).status, 200, "and Claude stays connected");
});

test("a computer Microsoft remembers someone on asks whoever connects Claude there to sign in", async (t) => {
  service.ouro.remembers = true;
  t.after(() => { service.ouro.remembers = false; });
  const sam = await connect(service, person());
  assert.equal(service.ouro.asked.prompt, "login", "asked again, instead of being let through");
  assert.equal((await rpc(service, sam.tokens.access_token, "tools/list")).status, 200);
});

test("a sign-in left waiting for the owner connects nobody's Claude without asking", async () => {
  const who = person();
  await connect(service, who);
  const theirs = await client(service);
  const web = browser(service);
  service.ouro.person = who;
  const asked = await web.press(await web.visit(theirs.address), "Continue");
  assert.match(asked.html, /Connect this desk to Claude\?[\s\S]*choose Not now/);
  assert.ok(asked.html.includes(who.email), "it names whose desk");
  assert.match((await web.press(asked, "Not now")).html, /Nothing was connected/);
  assert.match((await web.press(asked, "Connect")).html, /already used/, "and the question can't be answered again");
  const later = await web.press(await web.visit((await client(service)).address), "Continue");
  const phone = await open(who);
  assert.match((await phone.web.press(phone.page, "Sign out everywhere")).html, /signed out everywhere/);
  assert.match((await web.press(later, "Connect")).html, /nothing was connected/, "signing out everywhere takes the question back");
  // Nor someone new's, whose first desk it would be.
  const newcomer = person();
  service.ouro.person = newcomer;
  const other = browser(service);
  const make = await other.press(await other.visit((await client(service)).address), "Continue");
  assert.match(make.html, /Make your desk[\s\S]*connects it to the Claude that sent you here[\s\S]*choose Not now/);
  assert.ok(make.html.includes(newcomer.email));
  assert.match((await other.press(make, "Not now")).html, /Nothing was connected/);
  assert.equal((await service.rows(`SELECT 1 FROM ways_in WHERE person = '${newcomer.oid}'`)).length, 0, "and no desk was made");
});

test("someone signing in or making a desk is noted as using Desk, before any app asks for anything", async (t) => {
  const people = async () => (await service.rows("SELECT 1 FROM in_use WHERE kind = 'person'")).length;
  // Started afresh each time, because a person is noted once a minute at most.
  const fresh = async () => { await service.stop(); await service.start(); await service.rows("DELETE FROM in_use"); };
  const web = browser(service);
  service.ouro.person = person();
  const { address } = await client(service);
  await fresh();
  await web.visit(service.url);
  await web.visit(`${service.url}/callback?state=made-up&code=made-up`);
  assert.equal(await people(), 0, "pages anyone can open say nothing");
  const page = await web.visit(address.replace(/^https?:\/\/[^/]+/, service.url));
  assert.equal(await people(), 1);
  await fresh();
  const { fetch } = globalThis;
  let left;
  const back = t.mock.method(globalThis, "fetch", async (...asked) => {
    if (String(asked[0]).startsWith(`${service.url}/callback?`)) {
      left = await people();
      await fresh();
    }
    return fetch(...asked);
  });
  const make = await web.press(page, "Continue");
  back.mock.restore();
  assert.equal(left, 1, "on the way to signing in");
  assert.equal(await people(), 1, "and on coming back");
  await fresh();
  await web.press(make, "Make my desk");
  assert.equal(await people(), 1);
  const { web: theirs } = await open(service.ouro.person);
  await fresh();
  assert.match((await theirs.visit(`${service.url}/account`)).html, /Sign out everywhere/);
  assert.equal(await people(), 1, "and on their own page, already signed in");
});

test("signing out everywhere stops Claude and every page at once, and keeps the notes", async () => {
  const who = person();
  const sam = await connect(service, who);
  await sam.save({ title: "Spare key", text: "With Jo." });
  const { web, page } = await open(who);
  assert.match((await web.press(page, "Sign out everywhere")).html, /signed out everywhere/);
  assert.equal((await rpc(service, sam.tokens.access_token, "tools/list")).status, 401);
  assert.equal((await sam.app.refresh(sam.tokens.refresh_token)).error, "invalid_grant");
  assert.match((await (await connect(service, who)).search({ words: "key" })).text, /With Jo/);
});

test("a deleted desk is shut at once, then erased with everything only its owner was in, and the same person can start again", async () => {
  const [samIs, kitIs] = [person(), person()];
  const [sam, kit] = [await connect(service, samIs), await connect(service, kitIs)];
  await sam.save({ title: "Diary", text: "marmalade" });
  await sam.call("space_share", { title: "Just me" });
  const shared = await sam.call("space_share", { title: "Trip plan" });
  const space = /https?:\S+\/spaces\/\S+/.exec(shared.text)[0];
  let { web, page } = await open(samIs);
  page = await web.press(await web.visit(space), "Make a link", { name: "Sam" });
  const link = /value="([^"]+\/join\/[^"]+)"/.exec(page.html)[1];
  const kits = browser(service);
  service.ouro.person = kitIs;
  await kits.press(await kits.press(await kits.visit(link), "Continue"), "Join", { name: "Kit" });

  service.ouro.person = samIs;
  page = await web.press(await web.visit(`${service.url}/account`), "Delete my desk");
  assert.match(page.html, /can't be undone[\s\S]*only you are in it: Just me[\s\S]*You leave Trip plan[\s\S]*Your Ouro sign-in[\s\S]*Download a copy[\s\S]*Delete my desk/);
  assert.equal((await rpc(service, sam.tokens.access_token, "tools/list")).status, 200, "asking changes nothing");
  assert.match((await web.press(page, "Delete my desk")).html, /being deleted/);
  assert.match((await web.press(page, "Delete my desk")).html, /it.*s being erased/, "pressing twice says so too");
  assert.equal((await rpc(service, sam.tokens.access_token, "tools/list")).status, 401);
  await assert.rejects(connect(service, samIs), /This desk is closed/);

  const [{ account: id }] = await service.rows(`SELECT account FROM ways_in WHERE person = '${samIs.oid}'`);
  await service.tick();
  assert.equal((await service.rows(`SELECT 1 FROM accounts WHERE id = '${id}'`)).length, 1, "not while something they asked for may still be running");
  // One that stays for more than an hour is news.
  await service.rows("INSERT INTO accounts (id, ours, created, last, closed) VALUES ('stuck', 1, '2026-01-01', '2026-01-01', 1)");
  await service.tick();
  assert.ok(service.ouro.news.some(({ event }) => event === "1 deleted desk was not erased within the hour"));
  // So is a sign-in the other job (leaving.test.js) left lying, or kept because it couldn't tell.
  await service.rows("INSERT INTO leaving VALUES ('t', 'left', 1)");
  await service.rows("INSERT INTO kept VALUES ('unsure', 1)");
  await service.rows("INSERT INTO removed VALUES ('locked out', 1, 2)");
  await service.tick();
  for (const said of [/^1 Ouro sign-in has waited over three days/, /^1 Ouro sign-in was kept with no desk to open/, /^1 person can't sign in to Ouro/]) assert.ok(service.ouro.news.some(({ event }) => said.test(event)), said);
  await service.rows(`UPDATE accounts SET closed = closed - 60000 WHERE id = '${id}'`);
  await service.tick();
  await service.tick();
  assert.equal((await service.rows(`SELECT id FROM accounts WHERE id = '${id}' UNION ALL SELECT account FROM ways_in WHERE account = '${id}' UNION ALL SELECT account FROM members WHERE account = '${id}' UNION ALL SELECT id FROM spaces WHERE title = 'Just me'`)).length, 0);
  assert.equal((await service.rows(`SELECT person FROM leaving WHERE person = '${samIs.oid}'`)).length, 1);
  assert.equal((await service.rows("SELECT sum(count) AS n FROM counts WHERE ours = 0 AND name = 'desk_deleted'"))[0].n, 1);
  assert.ok(!readdirSync(join(service.store, "v3/artifacts"), { recursive: true }).some((name) => name.includes(id)), "its repository is gone");
  assert.match((await kit.call("space_share", {})).text, /Trip plan, with nobody else yet/);

  const again = await connect(service, samIs);
  assert.match((await again.search()).text, /desk is empty/);
});

test("Claude gets the address of the account page, and changes nothing", async () => {
  const sam = await connect(service, person());
  assert.match((await sam.call("desk_account", {})).text, /\/account\n/);
  assert.match((await sam.call("desk_account", { page: "download" })).text, /desk_account has no input called page\. It takes no inputs\. /);
});
