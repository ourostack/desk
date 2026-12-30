// What infra/connected.mjs says about who is using hosted Desk, from made-up log lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../infra/connected.mjs", import.meta.url));
const call = (ua) => ["desk", `desk-hosted auth: request POST /mcp 200 12ms ua="${ua}"`];
const crew = (place) => [place, "desk-hosted: listening on 8080 for https://crew.ouro.bot/mcp; GitHub callback none"];

// `lines` are [container, text], oldest first. Cloudflare gives those that hold the text asked for, newest first, up to the limit.
function connected(lines) {
  const cloudflare = `const lines = ${JSON.stringify(lines)}.map(([trigger, message], timestamp) => ({ timestamp, $metadata: { trigger, message } })).reverse();
globalThis.fetch = async (url, { body }) => {
  const { limit, parameters } = JSON.parse(body);
  return Response.json({ success: true, result: { events: { events: lines.filter((line) => line.$metadata.message.includes(parameters.filters[0].value)).slice(0, limit) } } });
};`;
  const { status, stdout } = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(cloudflare)}`, SCRIPT], { encoding: "utf8" });
  return { status, said: stdout.trim().split("\n").at(-1) };
}

test("the check's own calls and the made-up Crew are nobody", () => {
  assert.deepEqual(connected([call("hosted-desk-check"), crew("a"), ["a", "desk-hosted relay: Desk started for sam"]]), { status: 0, said: "nobody connected" });
});

test("a client built on Node is somebody", () => {
  assert.equal(connected([call("node")]).status, 75);
});

test("a Crew is in use until its container exits, whatever its member's name starts with", () => {
  const up = [crew("a"), ["a", "desk-hosted relay: Desk started for samantha"]];
  assert.equal(connected(up).status, 75);
  assert.equal(connected([...up, ["a", "Container exited with 0"]]).status, 0);
});

test("a log too long to read whole says nothing, since a person could be in the rest", () => {
  const { status, said } = connected([call("Claude-User"), ...Array.from({ length: 2_000 }, () => call("hosted-desk-check"))]);
  assert.equal(status, 78);
  assert.match(said, /^UNREAD log-unread: /);
});
