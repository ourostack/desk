import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { changed, contentOf, statusOf, titleOf, undone } from "../src/notes.js";
import { connect, person, startService } from "./service.js";

let service;
before(async () => { service = await startService(); });
after(() => service?.close());

const CARD = "---\nschema_version: 1\ntitle: fix-boiler\nstatus: blocked\n---\n\n# Fix the boiler\n\nThe part is on order.\n";

test("top lines aren't taken for the title, and a card keeps its own words", () => {
  assert.equal(titleOf(CARD), "Fix the boiler");
  assert.equal(titleOf("---\nabout: jo\n---\nCall her."), "Call her.");
  assert.deepEqual([CARD, CARD.replace("blocked", "validating"), CARD.replace("blocked", "cancelled"), "# Hat\n\nstatus: done\n", "---\n\nA line above.\n\n---\n"].map(statusOf), ["waiting", "open", "done", null, null]);
  assert.equal(changed(CARD, { status: "waiting" }), CARD, "it says so already");
  assert.equal(changed(CARD, { status: "open" }), CARD.replace("blocked", "processing"));
  assert.equal(contentOf("---\nabout: jo\n---\n\nCall her.", "Jo"), "---\nabout: jo\n---\n\n# Jo\n\nCall her.\n");
  assert.equal(contentOf(CARD.replace("on order", "here"), undefined, { body: CARD }), CARD.replace("on order", "here"));
  assert.equal(contentOf("Just words, changed.", undefined, { title: "Just words", body: "Just words.\n" }), "Just words, changed.\n", "no title is put where there was none");
});

test("a small change that was undone since is made again, and one that wasn't isn't", () => {
  const swap = { find: "9am", text: "10am" };
  assert.deepEqual(undone("At 10am.", swap), {});
  assert.deepEqual(undone("At 9am.", swap), swap);
  assert.deepEqual(undone("- milk and eggs", { find: "milk", text: "milk and eggs" }), {});
  assert.deepEqual(undone("- [x] milk", { add: "- [ ] milk" }), { add: "- [ ] milk" });
  assert.equal(changed("a $& a", { find: "$&", text: "$1" }), "a $1 a");
  assert.equal(changed("a a", { find: "a", text: "b" }), null);
});

test("one piece, more at the end and a status change only that, whatever else changed meanwhile", async () => {
  const desk = await connect(service, person());
  const { note, version } = await desk.save({ title: "Shopping", text: "- [ ] milk\n- [ ] eggs" });
  const [one, two] = await Promise.all([desk.save({ note, add: "- [ ] tea" }), desk.save({ note, find: "[ ] milk", text: "[x] milk" })]);
  for (const { isError, text } of [one, two]) assert.ok(!isError, text);
  assert.match((await desk.search({ note })).text, /- \[x\] milk\n- \[ \] eggs\n- \[ \] tea$/);
  const gone = await desk.save({ note, find: "[ ] milk", text: "[x] milk", version });
  assert.match(gone.text, /^Already done/, "the same again, as when an answer was lost");
  const unclear = await desk.save({ note, find: "- [", text: "+ [" });
  assert.ok(unclear.isError);
  assert.match(unclear.text, /isn't in the note exactly once[^]*eggs/);
  assert.match((await desk.save({ note, add: "- [ ] tea" })).text, /^Already done/);
  assert.equal((await desk.search({ note })).text.match(/tea/g).length, 1);
  await desk.save({ note, find: "\n- [ ] tea", text: "" });
  assert.match((await desk.save({ note, add: "- [ ] tea" })).text, /^Saved/, "it was taken out since");
});

test("what is still to do can be listed, and a status says what it was", async () => {
  const desk = await connect(service, person());
  const passport = await desk.save({ title: "Renew the passport", text: "Form is in the drawer.", status: "open" });
  const roof = await desk.save({ title: "Fix the roof", text: "Two slates.", status: "waiting" });
  await desk.save({ title: "Slates", text: "Grey ones." });
  const open = await desk.search({ status: "open" });
  assert.match(open.text, /all 2 open notes/);
  assert.match(open.text, /Renew the passport \(open\)/);
  assert.match(open.text, /Fix the roof \(waiting\)/);
  assert.match((await desk.search({ status: "done" })).text, /^Nothing is done/);
  assert.match((await desk.save({ note: roof.note, status: "done" })).text, /It was waiting, and is done now/);
  assert.match((await desk.save({ note: roof.note, status: "open" })).text, /^Saved/);
  assert.match((await desk.save({ note: roof.note, status: "done" })).text, /^Saved/, "done, undone and done again");
  const only = await desk.search({ status: "done", words: "slates" });
  assert.match(only.text, /Two slates/);
  assert.doesNotMatch(only.text, /Grey/);
  assert.match((await desk.search({ note: passport.note })).text, /status: open/);
});

test("a change that can't be told from a rewrite changes nothing", async () => {
  const desk = await connect(service, person());
  const { note, version } = await desk.save({ title: "Hat", text: "Blue." });
  for (const args of [{ add: "x" }, { note, find: "Blue" }, { note, version, text: "Red.", add: "x" }, { note, title: "Cap", status: "done" }]) {
    const { isError, text } = await desk.save(args);
    assert.ok(isError);
    assert.match(text, /^Nothing was changed/);
  }
  assert.match((await desk.search({ note })).text, /# Hat\n\nBlue\.$/);
});
