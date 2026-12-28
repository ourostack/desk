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

/** Whether today's `new_person` or `desk_made` has reached the day's limit, whoever they are. */
export const fullToday = async (env, name) => (await env.DB.prepare("SELECT sum(count) AS n FROM counts WHERE day = ? AND name = ?").bind(day(), name).first()).n >= NEW_A_DAY;

/** Counts someone whose sign-in opens no desk, once a day however often they sign in, because that's how Microsoft bills: for each person. */
export async function newPerson(env, ours, { tid, oid }) {
  if ((await timesToday(env, `new ${tid} ${oid}`)) === 1) await count(env, ours, "new_person");
}

/** Makes a newcomer's desk and answers as `whoIs` does, or `{ refused }` with `closed` (sign-ups aren't open), `busy` (too many new desks from one network today) or `full` (too many from everyone). */
export async function makeDesk(env, { tid, oid, email, ours }, request) {
  if (env.SIGN_UPS !== "open" && !ours) return { refused: "closed" };
  // A phone network or an office shares one address, and an IPv6 home has 2^64 of them.
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const [start, end] = ip.split("::").map((half) => half.split(":").filter(Boolean));
  const network = ip.includes(":") ? [...start, ...Array(end ? 8 - start.length - end.length : 0).fill("0"), ...(end ?? [])].slice(0, 4).join(":") : ip;
  if ((await timesToday(env, `network ${network}`)) > NEW_DESKS) return { refused: "busy" };
  if (await fullToday(env, "desk_made")) return { refused: "full" };
  const account = crypto.randomUUID();
  const [added] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO ways_in VALUES (?, ?, ?, ?)").bind(tid, oid, account, email),
    // Pressing the button twice makes one desk.
    env.DB.prepare("INSERT INTO accounts (id, ours, created, last) SELECT ?1, ?2, ?3, ?3 WHERE EXISTS (SELECT 1 FROM ways_in WHERE account = ?1)").bind(account, Number(ours), day()),
    ...stays(env, tid, oid),
  ]);
  if (added.meta.changes) await count(env, ours, "desk_made");
  return whoIs(env, { tid, oid });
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
