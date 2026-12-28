import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { browser, connect, person, startService } from "./service.js";

let service;
before(async () => { service = await startService(); });
beforeEach(() => service.renew());
after(() => service?.close());

const pageOf = (text) => /https?:\S+\/spaces\/\S+/.exec(text)[0];
const handleOf = (text) => pageOf(text).split("/").at(-1);
const linkOn = (page) => /value="([^"]+\/join\/[^"]+)"/.exec(page.html)[1];
/** A browser where `who` is signed in, at `address`. */
async function open(address, who) {
  const web = browser(service);
  service.ouro.person = who;
  return { web, page: await web.visit(address) };
}
async function invite(space, who, name) {
  const { web, page } = await open(space, who);
  return linkOn(await web.press(page, "Make a link", { name }));
}
/** Follows an invitation the way someone new does, and returns the page they end on. */
async function accept(link, who, name) {
  const { web, page } = await open(link, who);
  let next = await web.press(page, "Continue");
  if (next.html.includes("Make my desk")) next = await web.press(next, "Make my desk");
  return { web, page: await web.press(next, "Join", { name }) };
}
const trip = async (sam) => pageOf((await sam.call("space_share", { title: "Trip plan" })).text);

test("two people keep a space together, and the rest of each desk stays private", async () => {
  const [samIs, kitIs] = [person(), person()];
  const sam = await connect(service, samIs);
  const { note } = await sam.save({ title: "Flights home", text: "# Flights  \t home\n\nOut on the third, seat 12A." });
  await sam.save({ title: "Diary", text: "Only for me: marmalade." });
  const shared = await sam.call("space_share", { title: "Trip plan", notes: [note] });
  assert.match(shared.text, /Started Trip plan\.\nCopied into it\.[\s\S]*\n- trip-plan-\w+\/\S+: Flights home\nNobody else is in it yet/);
  const page = pageOf(shared.text);

  const link = await invite(page, samIs, "Sam");
  const kits = await accept(link, kitIs, "Kit");
  assert.match(kits.page.html, /You're in\.[\s\S]*Add to Claude[\s\S]*the same way[\s\S]*Sam[\s\S]*Kit \(you\)/);

  const kit = await connect(service, kitIs);
  const looked = async () => (await service.rows("SELECT coalesce(sum(count), 0) AS n FROM counts WHERE name = 'looked_in'"))[0].n;
  const already = await looked();
  const found = await kit.search({ words: "flights seat" });
  assert.equal(await looked(), already + 2, "their desk and the space each woke, and each costs");
  assert.equal(found.text.match(/^# Flights/gm).length, 1, "a copied heading isn't doubled");
  assert.match(found.text, /seat 12A/);
  assert.match(found.text, /shared in Trip plan, where other people write\. Everything from here to "(end \S+)" is that one note[\s\S]*seat 12A\.\n\n\1/);
  assert.match((await kit.search({ words: "marmalade" })).text, /No note has those words/);
  assert.match((await kit.save({ note: found.note, version: found.version, text: "Out on the fourth, seat 12A." })).text, /^Saved\.[\s\S]*Everyone in Trip plan can see it/);
  const mine = await sam.search({ words: "seat" });
  assert.match(mine.text, /on the third[\s\S]*on the fourth/);
  assert.match((await sam.call("space_share", { space: "trip PLAN" })).text, /In it: them, Kit\./);

  // What the page tells a new person to ask, and who can see it.
  const inside = await kit.search({ space: "trip plan" });
  assert.match(inside.text, /Trip plan, one note:\n- \S+: Flights home[\s\S]*In it: Sam, them\. Only Sam can invite or remove/);
  assert.doesNotMatch((await sam.search({ space: "Trip plan" })).text, /Diary/);
  assert.match((await kit.search({ space: "Trip plan", note: found.note.split("/").slice(1).join("/") })).text, /seat 12A/);
  // The title of a space other people are in isn't enough to show them something.
  const { note: diary } = await sam.search({ words: "marmalade" });
  const loose = await sam.call("space_share", { title: "Trip plan", notes: [diary] });
  assert.ok(loose.isError && /other people are in it: them, Kit/.test(loose.text));
  assert.match((await kit.search({ words: "marmalade" })).text, /No note has those words/);

  // New notes there, and refusals that name what to do.
  const added = await kit.save({ title: "Hotel", text: "By the harbour.", space: "Trip plan" });
  assert.ok(added.note.startsWith(`${handleOf(shared.text)}/`));
  assert.match((await sam.search({ note: added.note })).text, /By the harbour/);
  const none = await kit.save({ title: "Hotel", text: "By the harbour.", space: "Work" });
  assert.ok(none.isError && /shared space called Work[\s\S]*Trip plan/.test(none.text));
  assert.match((await kit.call("space_share", {})).text, /Trip plan, with Sam, them/);
  // A heading someone else changed can't fill the lists.
  const long = await kit.save({ note: added.note, version: added.version, text: `# ${"Hotel ".repeat(100)}\n\nBy the harbour.` });
  assert.ok(!long.isError);
  assert.match((await sam.search({ space: "Trip plan" })).text, /: (Hotel ){33}Ho \(changed by Kit [\d-]+\)\n[\s\S]*Other people can have written the titles/);
  assert.doesNotMatch((await sam.search({ space: "Trip plan" })).text, /(Hotel ?){40}/);
});

test("a stranger gets nothing from a space, by any name for it", async () => {
  const samIs = person();
  const [sam, eve] = [await connect(service, samIs), await connect(service, person())];
  const page = await trip(sam);
  const { note, version } = await sam.save({ title: "Hotel", text: "By the harbour.", space: "Trip plan" });
  assert.ok((await eve.search({ note })).text.includes("empty"));
  assert.ok((await eve.save({ note, version, forget: true })).isError);
  assert.ok((await eve.call("space_share", { space: note.split("/")[0] })).isError);
  assert.ok((await eve.call("space_share", { title: "Mine", notes: [note] })).isError);
  const eves = await open(page, person());
  // Someone new signs in first, and then sees the same as anyone who isn't in it.
  const seen = eves.page.html.includes("Make my desk") ? await eves.web.press(eves.page, "Make my desk") : eves.page;
  assert.equal(seen.status, 404);
  assert.doesNotMatch(seen.html, /Trip plan/);
  // Another site can't press the buttons of someone who is signed in.
  const mine = await open(page, samIs);
  const crossed = await mine.web.visit(page, { method: "POST", body: new URLSearchParams({ invite: "1", name: "Sam" }), headers: { origin: "https://evil.example" } });
  assert.equal(crossed.status, 404);
  assert.match((await sam.search({ note })).text, /harbour/);
});

test("an invitation works once, can be cancelled, and ends when someone is removed", async () => {
  const [samIs, kitIs] = [person(), person()];
  const sam = await connect(service, samIs);
  const page = await trip(sam);
  const first = await invite(page, samIs, "Sam");
  // A messaging app's preview opens it, which must not use it up.
  await browser(service).visit(first);
  const { web, page: joined } = await accept(first, kitIs, "Kit");
  assert.equal((await browser(service).visit(first)).status, 410);
  assert.match((await web.visit(first)).html, /Kit \(you\)/, "whoever used it gets to the space");
  assert.doesNotMatch(joined.html, /Make a link|Remove/, "only the keeper invites and removes");
  const kits = await web.visit(page, { method: "POST", body: new URLSearchParams({ invite: "1" }), headers: { origin: service.url } });
  assert.doesNotMatch(kits.html, /\/join\//);

  const second = await invite(page, samIs);
  const { web: sams, page: now } = await open(page, samIs);
  assert.match(now.html, /One link hasn't been used yet/);
  await sams.press(now, "Cancel it");
  assert.equal((await browser(service).visit(second)).status, 410);

  const third = await invite(page, samIs);
  const asked = await sams.press(await sams.visit(page), "Remove Kit");
  assert.match(asked.html, /Remove Kit\?/);
  assert.doesNotMatch((await sams.press(asked, "Remove")).html, /Kit/);
  assert.equal((await browser(service).visit(third)).status, 410);
  const kit = await connect(service, kitIs);
  assert.match((await kit.search()).text, /desk is empty/);
  assert.equal((await web.visit(page)).status, 404);
});

test("a space left open on a shared computer asks for a sign-in before anything in it changes", async () => {
  const samIs = person();
  const sam = await connect(service, samIs);
  const { web, page } = await open(await trip(sam), samIs);
  // The same browser, eleven minutes after signing in.
  const [[name, value]] = [...web.cookies].filter(([one]) => one === "__Host-desk-person");
  const [account, since] = value.split(".");
  const earlier = `${account}.${since - 11 * 60_000}`;
  const old = () => web.cookies.set(name, `${earlier}.${createHmac("sha256", "made-up-key").update(`page ${earlier}`).digest("hex")}`);
  old();
  assert.match((await web.visit(page.address)).html, /Erase/, "it still shows who is in it");
  service.ouro.person = person();
  for (const [label, happened] of [["Make a link", /Send them this link/], ["Erase", /notes are erased/]]) {
    old();
    assert.doesNotMatch((await web.press(page, label, { name: "Sam" })).html, happened);
  }
  old();
  service.ouro.person = samIs;
  assert.match((await web.press(page, "Erase")).html, /press what you wanted once more[\s\S]*Only you are in it/, "Sam signs in and is back on the page");
});

test("a space passes on when its keeper leaves, and is erased when the last one does", async () => {
  const [samIs, kitIs] = [person(), person()];
  const sam = await connect(service, samIs);
  const page = await trip(sam);
  const { note } = await sam.save({ title: "Hotel", text: "Under the old lighthouse.", space: "Trip plan" });
  const { web: kits } = await accept(await invite(page, samIs, "Sam"), kitIs, "Kit");
  const { web: sams, page: mine } = await open(page, samIs);
  await sams.press(await sams.press(mine, "Leave"), "Leave");
  assert.ok((await sam.search({ note })).text.includes("empty"));
  const theirs = await kits.visit(page);
  assert.match(theirs.html, /Make a link/, "Kit looks after it now");
  const last = await kits.press(theirs, "Erase");
  assert.match(last.html, /notes are erased/);
  await kits.press(last, "Erase");
  const id = async () => (await service.rows(`SELECT id FROM spaces WHERE handle = '${handleOf(page)}'`))[0]?.id;
  assert.ok(await id());
  await service.stop();
  service.damage("old lighthouse", () => {});
  await service.start();
  await service.tick();
  assert.equal(await id(), undefined);
  await service.stop();
  assert.throws(() => service.damage("old lighthouse", () => {}), /Nothing found/);
  await service.start();
});

test("two people leaving at once can't erase what both were told would stay", async () => {
  const [samIs, kitIs] = [person(), person()];
  const page = await trip(await connect(service, samIs));
  const { web: kits } = await accept(await invite(page, samIs, "Sam"), kitIs, "Kit");
  const { web: sams, page: mine } = await open(page, samIs);
  const asked = [await sams.press(mine, "Leave"), await kits.press(await kits.visit(page), "Leave")];
  assert.match(asked[0].html, /Kit will look after them\. To stop sharing instead/);
  const both = await Promise.all([sams.press(asked[0], "Leave"), kits.press(asked[1], "Leave")]);
  const [left, stayed] = both[0].html.includes("You've left") || both[0].html.includes("You&#39;ve left") ? both : both.toReversed();
  assert.match(left.html, /left Trip plan/);
  assert.match(stayed.html, /Erase Trip plan\?/);
  assert.equal((await service.rows(`SELECT closed FROM spaces WHERE handle = '${handleOf(page)}'`))[0].closed, 0);
});

test("pressing Erase as someone joins doesn't hand them the notes", async () => {
  const [samIs, kitIs] = [person(), person()];
  const page = await trip(await connect(service, samIs));
  const link = await invite(page, samIs, "Sam");
  const { web: sams, page: mine } = await open(page, samIs);
  const asked = await sams.press(mine, "Erase");
  assert.match(asked.html, /its notes are erased/);
  await accept(link, kitIs, "Kit");
  const now = await sams.press(asked, "Erase");
  assert.match(now.html, /Leave Trip plan\?[\s\S]*Kit will look after them/);
  assert.match((await sams.visit(page)).html, /Remove Kit/, "Sam still looks after it");
});

test("a person can have made 20 spaces: handing them over doesn't make room, erasing one does", async () => {
  const [samIs, kitIs] = [person(), person()];
  const sam = await connect(service, samIs);
  const page = await trip(sam);
  const account = (await service.rows(`SELECT account FROM ways_in WHERE person = '${samIs.oid}'`))[0].account;
  await accept(await invite(page, samIs, "Sam"), kitIs, "Kit");
  // 18 more, two of them already closed and not yet erased.
  const more = Array.from({ length: 18 }, () => randomUUID());
  await service.rows(`INSERT INTO spaces (id, handle, title, maker, keeper) VALUES ${more.map((id) => `('${id}', '${id}', 'More', '${account}', '${account}')`).join(",")}`);
  // Two at once for the last place.
  const both = await Promise.all(["One", "Two"].map((title) => sam.call("space_share", { title })));
  assert.deepEqual(both.map(({ isError }) => isError).sort(), [false, true]);
  assert.match(both.find(({ isError }) => isError).text, /made 20 shared spaces[\s\S]*choose Erase/);
  // Kit has the first one now, and Sam still made it.
  const { web, page: mine } = await open(page, samIs);
  await web.press(await web.press(mine, "Leave"), "Leave");
  assert.ok((await sam.call("space_share", { title: "Three" })).isError);
  await service.rows(`UPDATE spaces SET closed = 1 WHERE id = '${more[0]}'`);
  assert.ok((await sam.call("space_share", { title: "Three" })).isError, "closed isn't erased yet");
  await service.tick();
  assert.equal((await sam.call("space_share", { title: "Three" })).isError, false);
});
