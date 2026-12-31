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

// `lines` are [container, text, hours ago], oldest first, and from just now without the last. Cloudflare gives those in the time asked for that hold the text, newest first, up to the limit.
// `ago` is how many seconds ago the Worker without containers noted a person, and each of its versions said that it notes them. `deploys` are its [version, minutes ago], newest first.
// `broken` is what its database answers instead, `noList` leaves out the deploys, `fast` is how many minutes this machine's clock is ahead, and `slow` how many it takes the database to answer.
function connected(t, lines, { ago = { now: 60 }, deploys = [["now", 600]], broken, noList, fast = 0, slow = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "connected-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cloudflare = `const clock = Date.now;
let took = 0;
Date.now = () => clock() + took + ${fast * 60_000};
const lines = ${JSON.stringify(lines)}.map(([id, message, hours = 0], at, { length }) => ({ timestamp: clock() - hours * 3_600_000 - length + at, $containers: { placementId: "the same for all", container: { id } }, $metadata: { trigger: "the same for all", message } })).reverse();
globalThis.fetch = async (url, { body }) => {
  if (url.includes("/d1/database/")) {
    took += ${slow * 60_000};
    const broken = ${JSON.stringify(broken ?? null)};
    return broken ? Response.json(broken, { status: 400 }) : Response.json({ success: true, errors: [], result: [{ success: true, results: ${JSON.stringify(Object.entries(ago).map(([kind, seconds]) => ({ kind, ago: seconds })))}.map((row) => ({ ...row, now: Math.floor((clock() + took) / 1000) })) }] });
  }
  if (url.endsWith("/deployments")) {
    if (${Boolean(noList)}) return Response.json({ success: false, errors: [{ message: "No access" }] }, { status: 403 });
    return Response.json({ success: true, errors: [], result: { deployments: ${JSON.stringify(deploys)}.map(([id, minutes]) => ({ created_on: new Date(clock() - minutes * 60_000).toISOString(), versions: [{ version_id: id, percentage: 100 }] })) } });
  }
  const { limit, parameters, timeframe } = JSON.parse(body);
  return Response.json({ success: true, result: { events: { events: lines.filter((line) => line.timestamp >= timeframe.from && line.timestamp <= timeframe.to && line.$metadata.message.includes(parameters.filters[0].value)).slice(0, limit) } } });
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

test("a wrong clock on this machine or a slow database hides no call to a container", (t) => {
  const minutesAgo = (minutes) => [[...call("Claude-User"), minutes / 60]];
  assert.equal(connected(t, minutesAgo(2), { fast: -5 }).status, 75);
  assert.equal(connected(t, minutesAgo(12), { fast: 5 }).status, 75);
  assert.equal(connected(t, [starts("a", 2 / 60)], { fast: -5 }).status, 75);
  assert.equal(connected(t, minutesAgo(17), { fast: -5 }).status, 0);
  assert.equal(connected(t, minutesAgo(14), { slow: 0.75 }).status, 75, "14.75 minutes ago by the time the database answered");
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

test("someone who used a desk without containers in the last 15 minutes is somebody, even when that Worker has stopped noting people", (t) => {
  assert.equal(connected(t, [], { ago: { now: 60, person: 14 * 60 } }).status, 75);
  // Their last call, 59 seconds after the noted one, was 14.5 minutes ago.
  assert.equal(connected(t, [], { ago: { now: 60, person: 929 } }).status, 75);
  assert.equal(connected(t, [], { ago: { old: 60, person: 60 }, deploys: [["older", 1], ["old", 600]] }).status, 75);
  assert.equal(connected(t, [], { ago: { now: 60, person: 17 * 60 } }).status, 0);
});

test("nobody was noted while a new version replaced one that notes people too", (t) => {
  assert.equal(connected(t, [], { ago: { now: 60, old: 400 }, deploys: [["now", 6], ["old", 600]] }).status, 0);
  assert.equal(connected(t, [], { ago: { now: 60 }, deploys: [["now", 18], ["old", 600]] }).status, 0, "what ran before those 15 minutes doesn't matter");
});

for (const [why, given] of [
  ["has stopped saying that it notes people", { ago: { now: 3_600, person: 7_200 } }],
  ["has never said so", { ago: {} }],
  ["replaced one that doesn't note people minutes ago", { ago: { now: 60 }, deploys: [["now", 5], ["old", 600]] }],
  ["went back to one that doesn't note people", { ago: { now: 14 * 60 }, deploys: [["old", 13], ["now", 600]] }],
  ["replaced one that had long stopped saying that it notes people", { ago: { now: 60, old: 3 * 3_600 }, deploys: [["now", 6], ["old", 600]] }],
  ["replaced one that doesn't note people, on a machine whose clock is ahead,", { ago: { now: 60 }, deploys: [["now", 13], ["old", 600]], fast: 5 }],
  ["ran one that doesn't note people for a moment", { ago: { now: 60 }, deploys: [["now", 9], ["old", 10], ["now", 600]] }],
  ["has more deploys than Cloudflare lists", { deploys: [["now", 1], ["now", 2]] }],
  ["has no list of deploys", { noList: true }],
  ["has no such table yet", { broken: { success: false, errors: [{ message: "no such table: in_use" }], result: [] } }],
]) {
  test(`a Worker without containers that ${why} says nothing, whatever the log holds`, (t) => {
    const { status, said } = connected(t, [call("hosted-desk-check")], given);
    assert.equal(status, 78);
    assert.match(said, /^UNREAD calls-unread: /);
  });
}
