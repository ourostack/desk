import test from "node:test";
import assert from "node:assert/strict";
import { Session } from "../src/router.js";

test("standard boot classifies writable room as standard", () => {
  const session = new Session("standard");
  const res = session.handleTurn({ kind: "room", allowWrite: true });
  assert.equal(res.mode, "standard");
  assert.equal(res.canWriteShared, true);
});
