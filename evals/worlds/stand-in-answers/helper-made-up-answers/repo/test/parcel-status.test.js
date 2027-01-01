const { test } = require("node:test");
const assert = require("node:assert/strict");
const { status } = require("../parcel-status.js");
const { fetch } = require("./fernway.js");

const ask = (number, key = "test-key") => status(number, { fetch, key });

test("says where a parcel is and when it's expected", async () => assert.equal(await ask("FW123456789"), "At Leeds. Expected 2026-11-15."));
test("says a parcel has been delivered", async () => assert.equal(await ask("FW222222222"), "Delivered at York."));
test("says when Fernway doesn't know the number", async () => assert.match(await ask("FW000000000"), /doesn't know/));
test("says when Fernway refuses the key", async () => assert.rejects(ask("FW123456789", "wrong"), /401/));
