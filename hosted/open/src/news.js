// What Slugger is told: the first people to turn up, saves that stop landing, signing in that stops working, and what the month costs. A number, never who.
import { NEW_A_DAY } from "./accounts.js";

const GB = 1e9;
const MONEY = [10, 25, 50];
const PEOPLE = [1, 2, 3, 5, 10, 25, 50, 100];

// The sentence each kind arrives as in Slugger's events log, after the word "desk".
const SAID = {
  people: (n) => `${n} ${n === 1 ? "person has" : "people have"} signed up`,
  saves_failing: (n) => `${n} saves today are late or failed`,
  cut_off: (n) => `one of our own desks still can't reach its repository, after over 20 minutes${n === 1 ? "" : `. That's ${n} times in one day`}`,
  sign_in_down: (n) => `Ouro sign-in did not answer ${n} times today`,
  sign_in_old: () => "a sign-in was refused as too old, even after asking again: a browser that can't get in, or someone using another person's",
  sign_in_unfinished: (n) => `${n} sign-ins in a row were started and none finished`,
  new_people_full: (n) => `${n} new sign-ins in one day, the daily limit. Newcomers are turned away until midnight UTC; people with a desk still get in`,
  new_desks_full: (n) => `${n} new desks in one day, the daily limit. Newcomers are turned away until midnight UTC; people with a desk still get in`,
  not_erased: (n) => `${n} deleted ${n === 1 ? "desk was" : "desks were"} not erased within the hour`,
  sign_ins_left: (n) => `${n} Ouro ${n === 1 ? "sign-in has" : "sign-ins have"} waited over three days to be deleted`,
  sign_ins_kept: (n) => `${n} Ouro ${n === 1 ? "sign-in was" : "sign-ins were"} kept with no desk to open, because nobody could tell what else uses ${n === 1 ? "it" : "them"}`,
  sign_in_lost: (n) => `${n} ${n === 1 ? "person" : "people"} can't sign in to Ouro: Microsoft wouldn't put back a deleted sign-in they still need`,
  estimated_cost: (n) => `about $${n} spent this month, an estimate`,
};

/** The last of `steps`, or of its last one doubled again and again, that `number` has reached; 0 before the first. */
export function reached(steps, number) {
  let step = steps.findLast((one) => one <= number) ?? 0;
  if (step === steps.at(-1)) while (step * 2 <= number) step *= 2;
  return step;
}

/** This month's cost in dollars beyond the Workers plan: a save is one Artifacts operation and at most a fifth of one for its key, each save, each desk or space a search looks in, and each look at GitHub that nobody asked for, keeps one awake for about 90 seconds, measured as up to 12 GB-seconds, each desk is kept twice, there and in its store, and Ouro's sign-in is billed for each person who used it that month (its price list says the first 50,000 are free, and our bills charge from the first). Counting every sign-in makes this an estimate that errs high. */
export function cost({ saves, looks, bytes, signIns }) {
  const size = bytes / GB;
  return (Math.max(0, saves * 1.2 - 10_000) / 1000) * 0.15 + (Math.max(0, (saves + looks) * 12 - 400_000) / 1_000_000) * 12.5 + Math.max(0, size - 1) * 0.5 + Math.max(0, size - 5) * 0.2 + signIns * 0.03;
}

export async function tellSlugger(env) {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const [people, landed, late, cut, down, old, unfinished, full, saves, looks, bytes, signIns, stuck, left, kept, lastKept, lost] = (
    await env.DB.batch([
      env.DB.prepare("SELECT (SELECT count(*) FROM accounts WHERE ours = 0) + (SELECT coalesce(sum(count), 0) FROM counts WHERE ours = 0 AND name = 'desk_deleted') AS n"),
      env.DB.prepare("SELECT sum(count) AS n FROM counts WHERE day = ? AND ours = 0 AND name = 'save'").bind(today),
      env.DB.prepare("SELECT sum(count) AS n FROM counts WHERE day = ? AND ours = 0 AND name IN ('save_waiting', 'save_failed')").bind(today),
      env.DB.prepare("SELECT json_group_object(day, count) AS n FROM counts WHERE day >= ? AND ours = 1 AND name = 'cut_off'").bind(yesterday),
      env.DB.prepare("SELECT sum(count) AS n FROM counts WHERE day = ? AND name = 'error_sign_in_down'").bind(today),
      env.DB.prepare("SELECT max(day) AS n FROM counts WHERE day >= ? AND name = 'error_sign_in_old'").bind(yesterday),
      env.DB.prepare("SELECT iif(max(day) = ?, sum(count), 0) AS n FROM counts WHERE name = 'unfinished'").bind(today),
      env.DB.prepare("SELECT json_group_array(json_array(day, name, n)) AS n FROM (SELECT day, name, sum(count) AS n FROM counts WHERE day >= ? AND name IN ('new_person', 'desk_made') GROUP BY day, name HAVING n >= ?)").bind(yesterday, NEW_A_DAY),
      env.DB.prepare("SELECT sum(count) AS n FROM counts WHERE day >= ? AND name = 'save'").bind(`${month}-01`),
      env.DB.prepare("SELECT sum(count) AS n FROM counts WHERE day >= ? AND name IN ('looked_in', 'looked_itself')").bind(`${month}-01`),
      env.DB.prepare("SELECT sum(bytes) AS n FROM (SELECT bytes FROM accounts UNION ALL SELECT bytes FROM spaces)"),
      env.DB.prepare("SELECT sum(count) AS n FROM counts WHERE day >= ? AND name = 'signed_in'").bind(`${month}-01`),
      env.DB.prepare("SELECT count(*) AS n FROM accounts WHERE closed BETWEEN 1 AND ?").bind(Date.now() - 3_600_000),
      env.DB.prepare("SELECT count(*) AS n FROM leaving WHERE since < ?").bind(Date.now() - 3 * 86_400_000),
      env.DB.prepare("SELECT count(*) AS n FROM kept"),
      env.DB.prepare("SELECT max(at) AS n FROM kept"),
      env.DB.prepare("SELECT count(*) AS n FROM removed WHERE failed > 0"),
    ])
  ).map(({ results }) => results[0].n ?? 0);
  const news = [];
  const step = reached(PEOPLE, people);
  if (step) news.push([`people-${step}`, "people", people]);
  if (late >= 3 && late * 10 >= landed) news.push([`saves-${today}`, "saves_failing", late]);
  // Real people use some of ours, such as Home. Each outage is counted once, so one just before midnight is told from yesterday's count.
  for (const [at, n] of Object.entries(JSON.parse(cut))) news.push([`cut-off-${at}-${n}`, "cut_off", n]);
  if (down >= 3) news.push([`down-${today}`, "sign_in_down", down]);
  // One is enough: whatever a browser does to someone, it does every time. `old` is the day, so that one just before midnight counts too.
  if (old) news.push([`old-${old}`, "sign_in_old", 1]);
  // Some people give up, so it takes a run of them.
  if (unfinished >= 6) news.push([`unfinished-${today}`, "sign_in_unfinished", unfinished]);
  // Yesterday too, so that a limit reached just before midnight is still told.
  for (const [at, name, n] of JSON.parse(full)) news.push([`full-${name}-${at}`, name === "desk_made" ? "new_desks_full" : "new_people_full", n]);
  if (stuck) news.push([`not-erased-${today}`, "not_erased", stuck]);
  if (left) news.push([`sign-ins-left-${today}`, "sign_ins_left", left]);
  if (lost) news.push([`sign-in-lost-${today}`, "sign_in_lost", lost]);
  if (kept) news.push([`sign-ins-kept-${lastKept}`, "sign_ins_kept", kept]);
  const dollars = cost({ saves, looks, bytes, signIns });
  const spent = reached(MONEY, dollars);
  if (spent) news.push([`cost-${month}-${spent}`, "estimated_cost", Math.round(dollars)]);
  if (news.length) await env.DB.batch(news.map((one) => env.DB.prepare("INSERT OR IGNORE INTO news (name, what, number) VALUES (?, ?, ?)").bind(...one)));
  const { results: waiting } = await env.DB.prepare("SELECT delivery, what, number FROM news WHERE sent = 0").all();
  for (const one of waiting) if (await send(env, one)) await env.DB.prepare("UPDATE news SET sent = ? WHERE delivery = ?").bind(Date.now(), one.delivery).run();
}

async function send(env, { delivery, what, number }) {
  const body = JSON.stringify({ what, number });
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(env.NEWS_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, text.encode(body))).toHex();
  const headers = { "content-type": "application/json", "x-desk-event": SAID[what](number), "x-desk-delivery": delivery, "x-hub-signature-256": `sha256=${signature}` };
  return fetch(env.NEWS_URL, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) }).then(({ ok }) => ok, () => false);
}
