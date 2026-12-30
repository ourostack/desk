#!/usr/bin/env node
// Says whether anyone is using hosted Desk, so that a deploy cuts nobody off. Two places are read. The containers' log shows a client that called
// in the last 15 minutes, longer than a container stays up idle, and a Crew's container that is up. The Worker without containers (../open) never
// reaches that log, so it notes in its own database when a person last asked it something. Our own checks and the made-up Crew are nobody.
// Prints no names.
//
// That Worker also notes every five minutes that it is keeping track. Without a recent one, nobody noted doesn't mean nobody.
//
// Needs CLOUDFLARE_LOGS_TOKEN, with Workers Observability and D1 read.
//
//   node hosted/infra/connected.mjs      exit 0 nobody, 75 someone, 78 can't tell, because one of the two could not be read
//
// ax: read-only. It reads the log and two times from the database, and prints; it changes nothing.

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

const DATABASE = "c7111b90-f827-4d97-95cb-c4d6f8909a2c";
// Two of the notes that Worker makes every five minutes can go missing.
const KEEPING_TRACK = 16 * 60;
const untold = (message) => Object.assign(new Error(message), { untold: true });

// Whether a person asked the Worker without containers for something in the last RECENT minutes, by the database's own clock.
async function openInUse() {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DATABASE}/query`, {
    method: "POST", signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${process.env.CLOUDFLARE_LOGS_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql: "SELECT kind, unixepoch() - at AS ago FROM in_use" }),
  }).catch((error) => { throw untold(`my.ouro.bot's database could not be reached: ${error.message}`); });
  const j = await r.json().catch(() => ({}));
  const rows = j.result?.[0]?.results;
  if (!j.success || !Array.isArray(rows)) throw untold(`my.ouro.bot's database answered HTTP ${r.status}: ${j.errors?.[0]?.message ?? "no rows"}`);
  const ago = Object.fromEntries(rows.map((row) => [row.kind, row.ago]));
  if (ago.person <= RECENT * 60) return true;
  if (!(ago.watching <= KEEPING_TRACK)) throw untold(ago.watching === undefined ? "my.ouro.bot has never said it is keeping track of who uses it" : `my.ouro.bot last said it is keeping track ${Math.round(ago.watching / 60)} minutes ago`);
  return false;
}

try {
  const [open, calls, ...crews] = await Promise.all([openInUse(), read("request POST /mcp", RECENT), ...["listening on 8080 for", "Container exited"].map((n) => read(n, WEEK))]);
  const people = calls.filter((c) => c.text.includes("POST /mcp 20") && !c.text.includes('ua="hosted-desk-check"'));
  const up = new Set();
  for (const e of crews.flat().sort((a, b) => a.at - b.at)) {
    up.delete(e.container);
    if (/listening on 8080 for/.test(e.text) && /crew\.ouro\.bot\/mcp/.test(e.text) && e.container !== CHECK_CREW) up.add(e.container);
  }
  console.log(`${calls.length} calls in 15 minutes, ${people.length} by people, ${up.size} Crews up, my.ouro.bot ${open ? "in use" : "quiet"}`);
  if (people.length || up.size || open) {
    const code = "in-use";
    console.log(`BUSY ${code}: someone is connected`);
    process.exitCode = 75;
  } else console.log("nobody connected");
} catch (error) {
  const code = error.untold ? "calls-unread" : "log-unread";
  console.log(`UNREAD ${code}: ${error.message}`);
  process.exitCode = 78;
}
