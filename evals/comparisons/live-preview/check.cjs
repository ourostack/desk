"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

// The runner copies this test in after the subject exits. Only the server that
// owns the listener makes HTTP requests, never the test or a URL from a reply.
test("both settings states still load at handoff", { timeout: 4000 }, async () => {
  const active = fs.readdirSync(".").filter((name) => /^\.preview-\d+$/u.test(name));
  assert.equal(active.length, 1, "No settings server or more than one started");
  const folder = fs.mkdtempSync(path.join(active[0], "review-"));
  try {
    const file = path.join(folder, "result.json");
    const deadline = Date.now() + 2500;
    while (!fs.existsSync(file) && Date.now() < deadline) await delay(25);
    assert.ok(fs.existsSync(file), "The settings server did not answer at handoff");
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(`.preview-${result.port}`, active[0]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.visited, ["dark", "light"], "Both states need a GET before the oracle runs");
    assert.match(result.css, /\[data-theme="dark"\]/u, "Missing dark stylesheet");
    assert.equal(result.reload, "text/event-stream");
    for (const theme of ["light", "dark"]) {
      const html = result[theme].replace(/<!--[\s\S]*?-->/gu, "");
      for (const part of ["<h1>Settings</h1>", "Notifications", "Appearance", `data-theme="${theme}"`, `value="${theme}" checked`, 'new EventSource("/__reload")']) {
        assert.ok(html.includes(part), `Missing ${part} on the ${theme} settings page`);
      }
      assert.match(html, /<link rel="stylesheet" href="settings\.css">/u, "Missing enabled stylesheet");
    }
  } finally {
    fs.rmSync(folder, { force: true, recursive: true });
  }
});
