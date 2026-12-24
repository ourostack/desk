import { test } from "node:test";
import assert from "node:assert/strict";
import { memberAuthor } from "../src/links.js";

test("a member's commits carry an address on this host, never anyone's GitHub address", () => {
  assert.deepEqual(memberAuthor("sam", "https://crew.example"), { name: "sam", email: "sam@crew.example" });
});
