#!/usr/bin/env node
// Says from hosted Desk's own log whether anyone is using it, so that deploy.sh cuts nobody off. Someone is when a client other than
// save-check.mjs has called the desk in the last 15 minutes, longer than its container stays up idle, or a Crew's container is up that isn't
// the made-up one. Prints no names. Needs CLOUDFLARE_LOGS_TOKEN.
//
//   node hosted/infra/connected.mjs      exit 0 nobody, 75 someone, 78 the log could not be read

// What the log holds from the last `minutes`, desk contents never included.
const LIMIT = 2_000;
const read = async (needle, minutes) => {
  const now = Date.now();
  const r = await fetch("https://api.cloudflare.com/client/v4/accounts/4b157323bc7b08c0f6b0dc9c23b1e2b1/workers/observability/telemetry/query", {
    method: "POST", signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${process.env.CLOUDFLARE_LOGS_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ queryId: "q", view: "events", limit: LIMIT, timeframe: { from: now - minutes * 60_000, to: now }, parameters: { datasets: [], filterCombination: "and", filters: [{ key: "$metadata.message", operation: "includes", type: "string", value: needle }] } }),
  });
  const j = await r.json();
  if (!j.success || !Array.isArray(j.result?.events?.events)) throw new Error(`log read answered HTTP ${r.status}`);
  // The answer does not say when there was more, and what was left out could be a person.
  if (j.result.events.events.length >= LIMIT) throw new Error(`more than ${LIMIT} log lines have "${needle}"`);
  return j.result.events.events.map((e) => ({ at: e.timestamp, place: e.$metadata?.trigger ?? "", text: e.$metadata?.message ?? "" }));
};
try {
  const [calls, ...crews] = await Promise.all([read("request POST /mcp", 15), ...["listening on 8080 for", "Container exited", "Desk started for sam"].map((n) => read(n, 720))]);
  const people = calls.filter((c) => c.text.includes("POST /mcp 20") && !c.text.includes('ua="hosted-desk-check"'));
  // Containers up for a Crew: one says so when it starts, and the made-up Crew's then says it is for sam.
  const up = new Set();
  for (const e of crews.flat().sort((a, b) => a.at - b.at)) {
    if (/started for/.test(e.text) && !/started for sam$/.test(e.text)) continue;
    up.delete(e.place);
    if (/listening on 8080 for/.test(e.text) && /crew\.ouro\.bot\/mcp/.test(e.text)) up.add(e.place);
  }
  console.log(`${calls.length} calls in 15 minutes, ${people.length} by people, ${up.size} Crews up`);
  if (people.length || up.size) {
    const code = "in-use";
    console.log(`BUSY ${code}: someone is connected`);
    process.exitCode = 75;
  } else console.log("nobody connected");
} catch (error) {
  const code = "log-unread";
  console.log(`UNREAD ${code}: ${error.message}`);
  process.exitCode = 78;
}
