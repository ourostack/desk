#!/usr/bin/env node
// Says whether anyone is using hosted Desk, so that a deploy cuts nobody off. Two places are read. The containers' log shows a client that called
// in the last 15 minutes, longer than a container stays up idle, and a Crew's container that is up. The Worker without containers (../open) never
// reaches that log, so it notes in its own database when a person last asked it something. Our own checks and the made-up Crew are nobody.
// Prints no names.
//
// Each version of that Worker also says every five minutes that it notes people. Unless every version that was live in those 15 minutes kept saying
// so for as long as it was live, nobody noted doesn't mean nobody.
//
// All times are by that database's clock, since this machine's can be wrong.
//
// Needs CLOUDFLARE_LOGS_TOKEN, with Workers Observability read, and CLOUDFLARE_API_TOKEN, the one a deploy uses, with Workers Scripts and D1 read.
// With only the first set, it is used for everything.
//
//   node hosted/infra/connected.mjs      exit 0 nobody, 75 someone, 78 can't tell, because one of the two could not be read
//
// ax: read-only. It reads the log, a few times from the database and the list of deploys, and prints; it changes nothing.

const ACCOUNT = "4b157323bc7b08c0f6b0dc9c23b1e2b1";
const RECENT = 15;
// What the log holds from the last `minutes`, desk contents never included.
const LIMIT = 2_000;
// A Crew's container can stay up for days. The log goes back a week.
const WEEK = 7 * 24 * 60;
// The container of the Crew that save-check.mjs uses. A container keeps its id from one start to the next.
const CHECK_CREW = "ef18de06084857f282d3ad1bad7fba47912f01cdb16ae0334a48ad3eaef0a75f";
const read = async (needle, minutes, now) => {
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
// A person is noted once a minute at most, so their last call can be a minute later than the note.
const NOTED = (RECENT + 1) * 60;
// A version that was just replaced can answer for some seconds more.
const LIVE = NOTED + 60;
// Two of the times a version says it notes people can go missing.
const KEEPING_TRACK = 16 * 60;
const NEW = `It is new or notes nobody: check that the live version and its migrations are current, then run this again in five minutes, or ${LIVE / 60} after replacing one that notes nobody`;
const untold = (message) => Object.assign(new Error(message), { untold: true });

async function ask(what, path, body) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/${path}`, {
    method: body ? "POST" : "GET", signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_LOGS_TOKEN}`, "content-type": "application/json" }, body: body && JSON.stringify(body),
  }).catch((error) => { throw untold(`${what} could not be reached: ${error.message}`); });
  const j = await r.json().catch(() => ({}));
  if (!j.success) throw untold(`${what} answered HTTP ${r.status}: ${j.errors?.[0]?.message ?? "no reason"}`);
  return j.result;
}

// Whether a person asked the Worker without containers for something in the last RECENT minutes, and how far this machine's clock is behind the database's.
async function openInUse() {
  const asked = Date.now();
  let unsure;
  const [result, history] = await Promise.all([
    ask("my.ouro.bot's database", `d1/database/${DATABASE}/query`, { sql: "SELECT kind, unixepoch() - at AS ago, unixepoch() AS now FROM in_use" }).finally(() => { unsure = Date.now() - asked + 1000; }),
    ask("Cloudflare's list of my.ouro.bot's deploys", "workers/scripts/ouro-desk-open/deployments").catch((error) => error),
  ]);
  const rows = result?.[0]?.results;
  if (!Array.isArray(rows)) throw untold("my.ouro.bot's database answered without rows");
  const ago = Object.fromEntries(rows.map((row) => [row.kind, row.ago]));
  // Measured from before the question, and the database gives whole seconds, so this is too much by up to `unsure`, and never too little: the newest calls are always looked at.
  const behind = rows.length ? (rows[0].now + 1) * 1000 - asked : 0;
  if (ago.person <= NOTED) return { open: true, behind, unsure };
  if (history instanceof Error) throw history;
  if (!rows.length) throw untold(`no version of my.ouro.bot has said that it notes who uses it. ${NEW}`);
  const now = rows[0].now * 1000;
  // Newest first, up to the one that was already live when the time looked at began.
  const deploys = (history?.deployments ?? []).map(({ created_on, versions }) => ({ at: Date.parse(created_on), versions: versions.map((one) => one.version_id) })).sort((a, b) => b.at - a.at);
  const before = deploys.findIndex(({ at }) => at <= now - LIVE * 1000);
  if (before < 0) throw untold("Cloudflare's list of my.ouro.bot's deploys doesn't go back far enough");
  // Until when each of them was live.
  const until = new Map();
  let end = now;
  for (const { at, versions } of deploys.slice(0, before + 1)) {
    for (const id of versions) if (!until.has(id)) until.set(id, end);
    end = at;
  }
  for (const [id, last] of until) {
    if (ago[id] === undefined) throw untold(`version ${id.slice(0, 8)} of my.ouro.bot was live in the last ${LIVE / 60} minutes and hasn't said that it notes who uses it. ${NEW}`);
    const silent = ago[id] - (now - last) / 1000;
    if (silent > KEEPING_TRACK) throw untold(`version ${id.slice(0, 8)} of my.ouro.bot had not said for ${Math.round(silent / 60)} minutes that it notes who uses it: its five-minute job stopped or couldn't write. Run npx wrangler tail in hosted/open to see why, and this again once the job has run, or ${LIVE / 60} minutes after that version was replaced`);
  }
  return { open: false, behind, unsure };
}

try {
  const { open, behind, unsure } = await openInUse();
  const now = Date.now() + behind;
  const [calls, ...crews] = await Promise.all([read("request POST /mcp", RECENT + unsure / 60_000, now), ...["listening on 8080 for", "Container exited"].map((n) => read(n, WEEK, now))]);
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
