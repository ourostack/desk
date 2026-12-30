// What infra/connected.mjs says about who is using hosted Desk, from made-up log lines and counts of calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../infra/connected.mjs", import.meta.url));
const call = (ua) => ["desk", `desk-hosted auth: request POST /mcp 200 12ms ua="${ua}"`];
const starts = (container, hoursAgo) => [container, "desk-hosted: listening on 8080 for https://crew.ouro.bot/mcp; GitHub callback none", hoursAgo];
const exits = (container) => [container, "Container exited with 0"];
const CHECK_CREW = "ef18de06084857f282d3ad1bad7fba47912f01cdb16ae0334a48ad3eaef0a75f";

// `lines` are [container, text, hours ago], oldest first, and from just now without the last. Cloudflare gives those from the time asked for that hold the text, newest first, up to the limit.
// `counts` are [desk, minutes ago, type], the calls Cloudflare counted to desks without containers. The check's own search is counted `after` that many reads, and never without one.
function connected(t, lines, { counts = [], after = 0, broken, link = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "connected-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".ouro"));
  if (link) writeFileSync(join(dir, ".ouro", "hosted-open-check.json"), JSON.stringify({ url: "https://made-up.example/mcp/key" }));
  const cloudflare = `const lines = ${JSON.stringify(lines)}.map(([id, message, hours = 0], at, { length }) => ({ timestamp: Date.now() - hours * 3_600_000 - length + at, $containers: { placementId: "the same for all", container: { id } }, $metadata: { trigger: "the same for all", message } })).reverse();
const row = (name, minutes, type = "fetch") => ({ at: Date.now() - minutes * 60_000, name, type });
const counts = ${JSON.stringify(counts)}.map((one) => row(...one));
let searched, reads = 0;
const wait = globalThis.setTimeout;
globalThis.setTimeout = (done) => wait(done, 0);
globalThis.fetch = async (url, { body }) => {
  if (url.startsWith("https://made-up.example/")) { searched = row("crew-check", 0); throw new Error(url); }
  const asked = JSON.parse(body);
  if (url.endsWith("/graphql")) {
    const broken = ${JSON.stringify(broken ?? null)};
    if (broken) return Response.json(broken);
    const from = Date.parse(/datetime_geq:"([^"]+)"/.exec(asked.query)[1]);
    const all = [...counts, ...(searched && reads++ >= ${after} ? [searched] : [])].filter((one) => one.at >= from);
    return Response.json({ data: { viewer: { accounts: [{ durableObjectsInvocationsAdaptiveGroups: all.map(({ at, name, type }) => ({ sum: { requests: 1 }, dimensions: { datetimeMinute: new Date(Math.floor(at / 60_000) * 60_000).toISOString(), name, type } })) }] } }, errors: null });
  }
  const { limit, parameters, timeframe } = asked;
  return Response.json({ success: true, result: { events: { events: lines.filter((line) => line.timestamp >= timeframe.from && line.$metadata.message.includes(parameters.filters[0].value)).slice(0, limit) } } });
};`;
  writeFileSync(join(dir, "cloudflare.mjs"), cloudflare);
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", join(dir, "cloudflare.mjs"), SCRIPT], { encoding: "utf8", env: { ...process.env, HOME: dir } });
  return { status, said: stdout.trim().split("\n").at(-1), all: stdout + stderr };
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

test("someone on a desk without containers is somebody, and isn't named", (t) => {
  const { status, all } = connected(t, [], { counts: [["crew-made-up", 3]] });
  assert.equal(status, 75);
  assert.doesNotMatch(all, /made-up/);
});

test("the made-up desk's calls, desks' own timers and calls from before are nobody", (t) => {
  const { status, said } = connected(t, [], { counts: [["crew-check", 3], ["crew-made-up", 3, "alarm"], ["crew-made-up", 20]] });
  assert.deepEqual({ status, said }, { status: 0, said: "nobody connected" });
});

test("counts that run behind are waited for", (t) => {
  assert.equal(connected(t, [], { after: 6 }).status, 0);
});

for (const [why, given] of [
  ["never show the check's own search", { after: 100 }],
  ["are refused", { broken: { data: null, errors: [{ message: "not authorized" }] } }],
  ["name no account", { broken: { data: { viewer: { accounts: [] } }, errors: null } }],
  ["are too many to read whole", { counts: Array.from({ length: 5_000 }, () => ["crew-check", 1]) }],
  ["can't be proved current, with no link to the made-up desk here", { link: false }],
]) {
  test(`counts that ${why} say nothing, whatever the log holds`, (t) => {
    const { status, said, all } = connected(t, [call("hosted-desk-check")], given);
    assert.equal(status, 78);
    assert.match(said, /^UNREAD calls-unread: /);
    assert.doesNotMatch(all, /made-up\.example/);
  });
}
