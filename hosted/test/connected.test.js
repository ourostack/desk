// What infra/connected.mjs says about who is using hosted Desk, from made-up log lines and a made-up database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../infra/connected.mjs", import.meta.url));
const call = (ua) => ["desk", `desk-hosted auth: request POST /mcp 200 12ms ua="${ua}"`];
const starts = (container, hoursAgo) => [container, "desk-hosted: listening on 8080 for https://crew.ouro.bot/mcp; GitHub callback none", hoursAgo];
const exits = (container) => [container, "Container exited with 0"];
const CHECK_CREW = "ef18de06084857f282d3ad1bad7fba47912f01cdb16ae0334a48ad3eaef0a75f";

// `lines` are [container, text, hours ago], oldest first, and from just now without the last. Cloudflare gives those from the time asked for that hold the text, newest first, up to the limit.
// `ago` is how many seconds ago the Worker without containers noted a person and that it is keeping track. `broken` is what its database answers instead.
function connected(t, lines, { ago = { watching: 60 }, broken } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "connected-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cloudflare = `const lines = ${JSON.stringify(lines)}.map(([id, message, hours = 0], at, { length }) => ({ timestamp: Date.now() - hours * 3_600_000 - length + at, $containers: { placementId: "the same for all", container: { id } }, $metadata: { trigger: "the same for all", message } })).reverse();
globalThis.fetch = async (url, { body }) => {
  if (url.includes("/d1/database/")) {
    const broken = ${JSON.stringify(broken ?? null)};
    return broken ? Response.json(broken, { status: 400 }) : Response.json({ success: true, errors: [], result: [{ success: true, results: ${JSON.stringify(Object.entries(ago).map(([kind, seconds]) => ({ kind, ago: seconds })))} }] });
  }
  const { limit, parameters, timeframe } = JSON.parse(body);
  return Response.json({ success: true, result: { events: { events: lines.filter((line) => line.timestamp >= timeframe.from && line.$metadata.message.includes(parameters.filters[0].value)).slice(0, limit) } } });
};`;
  writeFileSync(join(dir, "cloudflare.mjs"), cloudflare);
  const { status, stdout } = spawnSync(process.execPath, ["--import", join(dir, "cloudflare.mjs"), SCRIPT], { encoding: "utf8" });
  return { status, said: stdout.trim().split("\n").at(-1) };
}

test("the check's own calls and the made-up Crew are nobody", (t) => {
  const { status, said } = connected(t, [call("hosted-desk-check"), starts(CHECK_CREW)]);
  assert.deepEqual({ status, said }, { status: 0, said: "nobody connected" });
});

test("a client built on Node is somebody", (t) => {
  assert.equal(connected(t, [call("node")]).status, 75);
});

test("a Crew is in use until its own container exits", (t) => {
  const up = [starts("a", 30), starts("b"), exits("b")];
  assert.equal(connected(t, up).status, 75);
  assert.equal(connected(t, [...up, exits("a")]).status, 0);
});

test("a log too long to read whole says nothing, since a person could be in the rest", (t) => {
  const { status, said } = connected(t, [call("Claude-User"), ...Array.from({ length: 2_000 }, () => call("hosted-desk-check"))]);
  assert.equal(status, 78);
  assert.match(said, /^UNREAD log-unread: /);
});

test("someone who used a desk without containers in the last 15 minutes is somebody, even when it has stopped keeping track", (t) => {
  assert.equal(connected(t, [], { ago: { watching: 60, person: 14 * 60 } }).status, 75);
  assert.equal(connected(t, [], { ago: { watching: 3_600, person: 60 } }).status, 75);
  assert.equal(connected(t, [], { ago: { watching: 60, person: 16 * 60 } }).status, 0);
});

for (const [why, given] of [
  ["has stopped keeping track", { ago: { watching: 3_600, person: 7_200 } }],
  ["never kept track", { ago: {} }],
  ["has no such table yet", { broken: { success: false, errors: [{ message: "no such table: in_use" }], result: [] } }],
]) {
  test(`a Worker without containers that ${why} says nothing, whatever the log holds`, (t) => {
    const { status, said } = connected(t, [call("hosted-desk-check")], given);
    assert.equal(status, 78);
    assert.match(said, /^UNREAD calls-unread: /);
  });
}
