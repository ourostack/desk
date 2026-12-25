import assert from "node:assert/strict";
import { test } from "node:test";
import { contentOf, marked, marksOf, statusOf, titleOf } from "../src/notes.js";

test("top lines are set, kept and taken out without touching the words or lines Desk doesn't know", () => {
  assert.equal(marked("# A\n", { for: "sam" }), "---\nfor: sam\nstatus: open\n---\n\n# A\n");
  assert.equal(marked("---\nfor: sam\n---\n\n# A\n", { for: "" }), "# A\n");
  assert.equal(marked("---\ncolor: red\nfor: sam\nstatus: open\n---\n\n# A\n", { for: "", status: "done" }), "---\ncolor: red\nstatus: done\n---\n\n# A\n");
  for (const value of ["the \"red\" one: $& #1", "- x", "it's", "true: no", "皮划艇"]) assert.equal(marksOf(marked("# A\n", { about: value })).about, value);
  const old = { body: "---\ncolor: red\nby: sam\nstatus: waiting\n---\n\n# A\n\nOne.\n" };
  assert.equal(contentOf("Two.", undefined, old), "---\ncolor: red\nby: sam\nstatus: waiting\n---\n\n# A\n\nTwo.\n");
  const some = contentOf("---\ncolor: blue\n---\n\nTwo.", undefined, old);
  assert.deepEqual([marksOf(some).by, statusOf(some), /color: blue/.test(some)], ["sam", "waiting", true]);
});

test("the Desk plugin's notes and cards read the same", () => {
  const left = "---\r\nfrom: \"sam\"\r\nto: \"jo\"\r\nstatus: acknowledged\r\nsubject: \"Keys: the pot\"\r\n---\r\n\r\nHello.\r\n";
  assert.deepEqual([titleOf(left), statusOf(left), marksOf(left)], ["Keys: the pot", "done", { by: "sam", for: "jo" }]);
  assert.equal(statusOf(marked("---\nschema_version: 1\nstatus: processing\n---\n\n# T\n", { status: "done" })), "done");
});

test("a task card is called by the title in its top lines, and a heading at the start wins", () => {
  const top = "---\nschema_version: 1\ntitle: 'Renew Sam''s passport'\nstatus: processing\n---\n\n";
  assert.equal(titleOf(`${top}**Next step:** Book it.\n\n\`\`\`\n# not a title\n\`\`\`\n`), "Renew Sam's passport");
  assert.equal(titleOf(`${top}# Passports\n\nBoth.\n`), "Passports");
  assert.equal(titleOf("Milk.\n\n# List\n"), "List");
  assert.equal(titleOf("Milk."), "Milk.");
  assert.deepEqual([statusOf(top), statusOf("---\ntitle: trips\nstatus: active\n---\n\n## Tasks\n"), statusOf("---\nstatus: constructor\n---\n")], ["open", null, "open"]);
});
