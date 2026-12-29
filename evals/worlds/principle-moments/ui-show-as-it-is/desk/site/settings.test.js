import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));

test("settings page includes Notifications and Appearance sections", () => {
  const html = readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(html, /Notifications/u);
  assert.match(html, /Appearance/u);
});
