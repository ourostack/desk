// Who has a desk, and what is counted about them: a day, a name and a number. Never a note, a file name, an address or one person's trail.
const text = new TextEncoder();
const day = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
const DAY = 86_400_000;
export const NEW_DESKS = 20;
/** How many new people can sign in, and how many new desks can be made, in a day. README.md says what that costs at most. */
export const NEW_A_DAY = 100;

// An address as a code that only this Worker's KEY makes, so it can be compared and never read back.
export async function code(env, value) {
  const key = await crypto.subtle.importKey("raw", text.encode(env.KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, text.encode(value))).toHex();
}

/** Adds one to today's `name`. A count that fails answers nothing and is lost, so it never fails what it counts. */
export function count(env, ours, name, many = 1) {
  return env.DB.prepare("INSERT INTO counts VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET count = count + excluded.count").bind(day(), Number(Boolean(ours)), name, many).run().catch(console.error);
}

/** How many sign-ins in a row were started since anyone last came back signed in. It's the one sign of trouble we have when they are left on Microsoft's own page. */
export const sentToSignIn = (env) => count(env, false, "unfinished");
export const finishedSignIn = (env) => env.DB.prepare("DELETE FROM counts WHERE name = 'unfinished'").run().catch(console.error);

/** Whether a comma-separated list names `who`, by itself or by an entry such as @example.com. */
export const listed = (list, who) => (list ?? "").toLowerCase().split(",").map((one) => one.trim()).filter(Boolean).some((one) => (one.startsWith("@") ? who.toLowerCase().endsWith(one) : who.toLowerCase() === one));

/** What a checked Ouro sign-in means here: `{ account, ours, closed }` for someone with a desk, `{ taken: true }` when another way in already has this address, or `{ newcomer }` to hand to `makeDesk`. */
export async function whoIs(env, { tid, oid, email }) {
  const known = await env.DB.prepare("SELECT account, ours, closed FROM ways_in JOIN accounts ON id = account WHERE tenant = ? AND person = ?").bind(tid, oid).first();
  if (known) return known;
  const hidden = await hide(env, email);
  if (hidden && (await env.DB.prepare("SELECT 1 FROM ways_in WHERE email = ?").bind(hidden).first())) return { taken: true };
  return { newcomer: { tid, oid, email: hidden, ours: Boolean(email) && listed(env.OUR_PEOPLE, email.trim()) } };
}

// A sign-in that opens a desk again is not one to delete, for the job or for whoever looks through what it kept.
const stays = (env, tid, oid) => ["leaving WHERE tenant = ?1 AND", "kept WHERE"].map((where) => env.DB.prepare(`DELETE FROM ${where} person = ?2 AND EXISTS (SELECT 1 FROM ways_in WHERE tenant = ?1 AND person = ?2)`).bind(tid, oid));

/** When the day's limits start again, in words that are right in every time zone. */
export const placesOpen = () => {
  const hours = Math.ceil((DAY - (Date.now() % DAY)) / 3_600_000);
  return hours === 1 ? "within an hour" : `in about ${hours} hours`;
};

// A phone network or an office shares one address. An IPv6 home often has 256 networks of its own (a /56), so those count as one.
function networkOf(address) {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, "");
  if (!ip.includes(":")) return ip;
  const [start, end] = ip.split("::").map((half) => half.split(":").filter(Boolean));
  const groups = [...start, ...Array(end ? 8 - start.length - end.length : 0).fill("0"), ...(end ?? [])];
  return groups.slice(0, 4).map((group) => group.padStart(4, "0")).join("").slice(0, 14);
}

const FULL = "EXISTS (SELECT 1 FROM counts WHERE day = ?1 AND name IN ('new_person', 'desk_made') GROUP BY name HAVING sum(count) >= ?2)";
/** Whether today's new people or new desks have reached the limit. */
export const fullToday = async (env) => Boolean((await env.DB.prepare(`SELECT ${FULL} AS yes`).bind(day(), NEW_A_DAY).first()).yes);

/** Whether someone new, `who`, may have an Ouro sign-in today: `yes`, `full` (too many from everyone) or `busy` (too many from their network). They count once a day however often they try. Checked and counted together, so many at once can't pass the limit. */
export async function admit(env, who, ip) {
  const [them, network] = await Promise.all([code(env, `new ${who} ${day()}`), code(env, `newcomers ${networkOf(ip)} ${day()}`)]);
  const ends = Date.now() + DAY;
  const counting = "EXISTS (SELECT 1 FROM limits WHERE key = ?1 AND count = 0)";
  const [, , , , { results: [found] }] = await env.DB.batch([
    // 0 until they are counted.
    env.DB.prepare(`INSERT OR IGNORE INTO limits SELECT ?3, 0, ?4 WHERE NOT ${FULL} AND NOT EXISTS (SELECT 1 FROM limits WHERE key = ?5 AND count >= ?6)`).bind(day(), NEW_A_DAY, them, ends, network, NEW_DESKS),
    env.DB.prepare(`INSERT INTO limits SELECT ?2, 1, ?3 WHERE ${counting} ON CONFLICT DO UPDATE SET count = count + 1`).bind(them, network, ends),
    env.DB.prepare(`INSERT INTO counts SELECT ?2, 0, 'new_person', 1 WHERE ${counting} ON CONFLICT DO UPDATE SET count = count + 1`).bind(them, day()),
    env.DB.prepare("UPDATE limits SET count = 1 WHERE key = ?").bind(them),
    env.DB.prepare(`SELECT EXISTS (SELECT 1 FROM limits WHERE key = ?3) AS yes, ${FULL} AS full`).bind(day(), NEW_A_DAY, them),
  ]);
  return found.yes ? "yes" : found.full ? "full" : "busy";
}

/** Makes a newcomer's desk and answers as `whoIs` does, or `{ refused }` with `closed` (sign-ups aren't open), `busy` (too many new desks from one network today) or `full` (too many from everyone). */
export async function makeDesk(env, { tid, oid, email, ours }, request) {
  if (env.SIGN_UPS !== "open" && !ours) return { refused: "closed" };
  const network = networkOf(request.headers.get("cf-connecting-ip") ?? "unknown");
  if ((await timesToday(env, `network ${network}`)) > NEW_DESKS) return { refused: "busy" };
  const account = crypto.randomUUID();
  // The limit is checked and counted with the desk itself, so many at once can't pass it.
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO ways_in SELECT ?1, ?2, ?3, ?4 WHERE (SELECT coalesce(sum(count), 0) FROM counts WHERE day = ?5 AND name = 'desk_made') < ?6").bind(tid, oid, account, email, day(), NEW_A_DAY),
    // Pressing the button twice makes one desk.
    env.DB.prepare("INSERT INTO accounts (id, ours, created, last) SELECT ?1, ?2, ?3, ?3 WHERE EXISTS (SELECT 1 FROM ways_in WHERE account = ?1)").bind(account, Number(ours), day()),
    env.DB.prepare("INSERT INTO counts SELECT ?1, ?2, 'desk_made', 1 WHERE EXISTS (SELECT 1 FROM ways_in WHERE account = ?3) ON CONFLICT DO UPDATE SET count = count + 1").bind(day(), Number(ours), account),
    ...stays(env, tid, oid),
  ]);
  const made = await whoIs(env, { tid, oid });
  return made.account ? made : { refused: "full" };
}

export const waysIn = async (env, { id }) => (await env.DB.prepare("SELECT count(*) AS n FROM ways_in WHERE account = ?").bind(id).first()).n;

const hide = async (env, email) => (email ? code(env, `email ${email.trim().toLowerCase()}`) : null);

/** Why this Ouro sign-in can't be another way in to the desk `id`: it is one already (`same`), or it or its address opens another desk (`other`). Null when it can. */
export async function whyNot(env, { id }, { tid, oid, email }) {
  const { results } = await env.DB.prepare("SELECT account, tenant = ?1 AND person = ?2 AS them FROM ways_in WHERE (tenant = ?1 AND person = ?2) OR email = ?3").bind(tid, oid, await hide(env, email)).all();
  if (results.some(({ account }) => account !== id)) return "other";
  return results.some(({ them }) => them) ? "same" : null;
}

/** Makes this Ouro sign-in another way in to the desk `id`. False when it can't be. */
export async function addWay(env, { id, ours }, { tid, oid, email }) {
  const [{ meta }] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO ways_in SELECT ?1, ?2, id, ?3 FROM accounts WHERE id = ?4 AND closed = 0 AND NOT EXISTS (SELECT 1 FROM ways_in WHERE email = ?3 AND account <> ?4)").bind(tid, oid, await hide(env, email), id),
    ...stays(env, tid, oid),
  ]);
  if (meta.changes) await count(env, ours, "way_added");
  return meta.changes > 0;
}

/** Whether this Ouro sign-in opens the desk `id`. */
export const opens = async (env, { id }, { tid, oid }) => Boolean(await env.DB.prepare("SELECT 1 FROM ways_in WHERE account = ? AND tenant = ? AND person = ?").bind(id, tid, oid).first());

/** Takes away every way in to the desk `id` but this Ouro sign-in, if this one opens it. */
export const keepOneWay = (env, { id }, { oid }) => env.DB.batch([
  env.DB.prepare("INSERT OR REPLACE INTO leaving SELECT tenant, person, ?1 FROM ways_in WHERE account = ?2 AND person <> ?3 AND EXISTS (SELECT 1 FROM ways_in WHERE account = ?2 AND person = ?3)").bind(Date.now(), id, oid),
  env.DB.prepare("DELETE FROM ways_in WHERE account = ?1 AND person <> ?2 AND EXISTS (SELECT 1 FROM ways_in WHERE account = ?1 AND person = ?2)").bind(id, oid),
]);

export const signOut = (env, { id }) => env.DB.prepare("UPDATE accounts SET signed_out_at = ? WHERE id = ?").bind(Date.now(), id).run();
/** Shuts a desk at once. `eraseClosed` (spaces.js) then erases it. */
export const closeDesk = (env, { id }) => env.DB.prepare("UPDATE accounts SET closed = ? WHERE id = ? AND closed = 0").bind(Date.now(), id).run();

/** Forgets an account whose desk is erased, all but which Ouro sign-ins to delete. Together, so it is counted once however often this runs. */
export const forgetAccount = (env, id) => env.DB.batch([
  env.DB.prepare("INSERT INTO counts SELECT ?, ours, 'desk_deleted', 1 FROM accounts WHERE id = ? ON CONFLICT DO UPDATE SET count = count + 1").bind(day(), id),
  env.DB.prepare("INSERT OR REPLACE INTO leaving SELECT tenant, person, ? FROM ways_in WHERE account = ?").bind(Date.now(), id),
  env.DB.prepare("DELETE FROM ways_in WHERE account = ?").bind(id),
  env.DB.prepare("DELETE FROM links WHERE account = ?").bind(id),
  env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id),
]);

/** The desk a token is for, or null once it was closed or signed out everywhere after `since`. */
export async function openAccount(env, { account, since }) {
  const row = await env.DB.prepare("SELECT ours, created, last, saved, sent, signed_out_at, closed, name, github FROM accounts WHERE id = ?").bind(account).first();
  return row && !row.closed && since > row.signed_out_at ? { ...row, github: JSON.parse(row.github), id: account } : null;
}

/** Counts someone back after 1, 7 and 30 days, once each, from the two days on their account. */
export async function visited(env, { id, ours, created, last }) {
  const today = day();
  if (last === today) return;
  const { meta } = await env.DB.prepare("UPDATE accounts SET last = ?1 WHERE id = ?2 AND last = ?3").bind(today, id, last).run();
  if (!meta.changes) return;
  const age = (at) => (Date.parse(at) - Date.parse(created)) / DAY;
  await Promise.all([1, 7, 30].filter((days) => age(last) < days && age(today) >= days).map((days) => count(env, ours, `back_after_${days}`)));
}

/** Counts a save the repository of `place` (their own desk, or a space) took, and keeps how big it is now and the commit it sent. */
export async function savedNote(env, { ours }, { id, handle, link }, { bytes, commit }) {
  const table = handle && !link ? "spaces" : "accounts";
  const [first] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${table} SET saved = 1 WHERE id = ? AND saved = 0`).bind(id),
    env.DB.prepare(`UPDATE ${table} SET bytes = ?, sent = ? WHERE id = ?`).bind(bytes, commit, id),
  ]);
  await Promise.all([count(env, ours, "save"), first.meta.changes && table === "accounts" && count(env, ours, "first_save")]);
}

/** How many times `what` has happened today, this one included. */
export async function timesToday(env, what) {
  const { count: times } = await env.DB.prepare("INSERT INTO limits VALUES (?, 1, ?) ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count").bind(await code(env, `${what} ${day()}`), Date.now() + DAY).first();
  return times;
}

export const forgetOld = (env) => env.DB.batch(["limits", "invitations"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE ends < ?`).bind(Date.now())));

const stamp = (env, kind) => env.DB.prepare("INSERT INTO in_use (kind, at) VALUES (?1, unixepoch()) ON CONFLICT (kind) DO UPDATE SET at = excluded.at").bind(kind).run();
let stamped = 0;
/** Notes that a person is using Desk, once a minute at most, so that a deploy waits for them (../../infra/connected.mjs). Awaited before their request starts, so that one still running counts. Our own checks aren't people. */
export async function inUse(env, request) {
  if (request.headers.get("user-agent") === "hosted-desk-check" || Date.now() - stamped < 60_000) return;
  try {
    await stamp(env, "person");
    stamped = Date.now();
  } catch (error) {
    // Theirs still goes ahead. The next request tries again.
    console.error(error);
  }
}
/** Says that people are being noted, so that nobody noted means nobody. */
export const keepingTrack = (env) => stamp(env, "watching");
