#!/usr/bin/env node
// Says whether anyone is using hosted Desk, so that a deploy cuts nobody off. Three places are read: the containers' own log, for a client other
// than save-check.mjs that called in the last 15 minutes, longer than a container stays up idle; the same log, for a Crew's container that is up
// and isn't the made-up one; and Cloudflare's count of calls to each desk of the Worker without containers (hosted/open), whose calls never reach
// that log. There, every call counts but a desk's own timer and the made-up desk's. Prints no names.
//
// Cloudflare's counts run about a minute behind and look the same when they are stuck as when nobody called. So this searches the made-up desk
// itself, and believes the counts only once they show that search. Someone who first called in that last minute can still be missed.
//
// Needs CLOUDFLARE_LOGS_TOKEN, with Workers Observability and Account Analytics read, and ~/.ouro/hosted-open-check.json (../open/check.mjs).
//
//   node hosted/infra/connected.mjs      exit 0 nobody, 75 someone, 78 can't tell, because one of the three could not be read
//
// ax: read-only. It queries the log and the counts, searches the made-up desk and prints; it changes nothing.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ACCOUNT = "4b157323bc7b08c0f6b0dc9c23b1e2b1";
const RECENT = 15;
// What the log holds from the last `minutes`, desk contents never included.
const LIMIT = 2_000;
// A Crew's container can stay up for days. The log goes back a week.
const WEEK = 7 * 24 * 60;
// The container of the Crew that save-check.mjs uses. A container keeps its id from one start to the next.
const CHECK_CREW = "ef18de06084857f282d3ad1bad7fba47912f01cdb16ae0334a48ad3eaef0a75f";
const read = async (needle, minutes) => {
  const now = Date.now();
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/observability/telemetry/query`, {
    method: "POST", signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${process.env.CLOUDFLARE_LOGS_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ queryId: "q", view: "events", limit: LIMIT, timeframe: { from: now - minutes * 60_000, to: now }, parameters: { datasets: [], filterCombination: "and", filters: [{ key: "$metadata.message", operation: "includes", type: "string", value: needle }] } }),
  });
  const j = await r.json();
  if (!j.success || !Array.isArray(j.result?.events?.events)) throw new Error(`log read answered HTTP ${r.status}`);
  // The answer does not say when there was more, and what was left out could be a person.
  if (j.result.events.events.length >= LIMIT) throw new Error(`more than ${LIMIT} log lines have "${needle}"`);
  return j.result.events.events.map((e) => ({ at: e.timestamp, container: e.$containers?.container?.id, text: e.$metadata?.message ?? "" }));
};

// The desk of the Worker without containers that ../open/check.mjs uses, and its private link.
const CHECK_DESK = "crew-check";
const LINK = join(homedir(), ".ouro", "hosted-open-check.json");
const MOST = 5_000;
const TRIES = 18;
const uncounted = (message) => Object.assign(new Error(message), { uncounted: true });
const minuteOf = (time) => Math.floor(Date.parse(time) / 60_000);

// The calls to each desk since `from`, a desk's own timer left out.
const counted = async (from) => {
  const query = `{viewer{accounts(filter:{accountTag:"${ACCOUNT}"}){durableObjectsInvocationsAdaptiveGroups(limit:${MOST},filter:{datetime_geq:"${from}",scriptName:"ouro-desk-open"},orderBy:[datetimeMinute_DESC]){sum{requests} dimensions{datetimeMinute name type}}}}}`;
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST", signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${process.env.CLOUDFLARE_LOGS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ query }),
  });
  const j = await r.json();
  const rows = j.data?.viewer?.accounts?.[0]?.durableObjectsInvocationsAdaptiveGroups;
  if (j.errors?.length || !Array.isArray(rows)) throw new Error(`HTTP ${r.status}`);
  if (rows.length >= MOST) throw new Error(`more than ${MOST} rows`);
  return rows.map((row) => row.dimensions).filter((one) => one.type !== "alarm");
};

// How many desks without containers someone else called.
async function openDesks() {
  let url;
  try {
    ({ url } = JSON.parse(readFileSync(LINK, "utf8")));
  } catch (error) {
    throw uncounted(`${LINK} is missing or unreadable here (${error.code ?? "not what it should hold"})`);
  }
  const began = new Date();
  const from = new Date(began - RECENT * 60_000).toISOString();
  // What it answers doesn't matter, since a call that fails in the desk is counted too. Its error could hold the link.
  await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(60_000), headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_search", arguments: { note: "checks/desk-check.md" } } }),
  }).catch(() => {});
  for (let left = TRIES; left; left -= 1) {
    const calls = await counted(from).catch((error) => { throw uncounted(`Cloudflare did not give the calls to each desk: ${error.message}`); });
    const people = new Set(calls.filter((one) => one.name !== CHECK_DESK).map((one) => one.name));
    if (people.size || calls.some((one) => one.name === CHECK_DESK && minuteOf(one.datetimeMinute) >= minuteOf(began))) return people.size;
    await new Promise((done) => setTimeout(done, 10_000));
  }
  throw uncounted("Cloudflare's count of calls to each desk is over 3 minutes behind");
}

try {
  const open = await openDesks();
  // Read last, because the log is the more current of the two.
  const [calls, ...crews] = await Promise.all([read("request POST /mcp", RECENT), ...["listening on 8080 for", "Container exited"].map((n) => read(n, WEEK))]);
  const people = calls.filter((c) => c.text.includes("POST /mcp 20") && !c.text.includes('ua="hosted-desk-check"'));
  const up = new Set();
  for (const e of crews.flat().sort((a, b) => a.at - b.at)) {
    up.delete(e.container);
    if (/listening on 8080 for/.test(e.text) && /crew\.ouro\.bot\/mcp/.test(e.text) && e.container !== CHECK_CREW) up.add(e.container);
  }
  console.log(`${calls.length} calls in 15 minutes, ${people.length} by people, ${up.size} Crews up, ${open} desks without containers in use`);
  if (people.length || up.size || open) {
    const code = "in-use";
    console.log(`BUSY ${code}: someone is connected`);
    process.exitCode = 75;
  } else console.log("nobody connected");
} catch (error) {
  const code = error.uncounted ? "calls-unread" : "log-unread";
  console.log(`UNREAD ${code}: ${error.message}`);
  process.exitCode = 78;
}
