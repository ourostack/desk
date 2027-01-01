import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarName, csvName } from "./names.js";

test("puts the harbour in both names", () => {
  assert.equal(csvName("2026-12", "Whitby"), "tides-Whitby-2026-12.csv");
  assert.equal(calendarName("2026-12", "Whitby"), "tides-Whitby-2026-12.ics");
});

test("leaves the harbour out when there is none", () => {
  assert.equal(csvName("2026-12"), "tides-2026-12.csv");
  assert.equal(calendarName("2026-12"), "tides-2026-12.ics");
});
