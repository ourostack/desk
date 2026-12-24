// Who has a desk, and what is counted about them: a day, a name and a number. Never a note, a file name, an address or one person's trail.
const text = new TextEncoder();
const day = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
const DAY = 86_400_000;
export const NEW_DESKS = 20;

// An address as a code that only this Worker's KEY makes, so it can be compared and never read back.
export async function code(env, value) {
  const key = await crypto.subtle.importKey("raw", text.encode(env.KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, text.encode(value))).toHex();
}

/** Adds one to today's `name`. A count that fails is lost, so it never fails what it counts. */
export function count(env, ours, name, when = day()) {
  return env.DB.prepare("INSERT INTO counts VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1").bind(when, Number(Boolean(ours)), name).run().catch(console.error);
}

/** How many people in a row were sent to Ouro's sign-in since anyone last came back signed in. It's the one sign of trouble we have when they are left on Microsoft's own page. */
export const sentToSignIn = (env) => count(env, false, "unfinished", "in a row");
export const finishedSignIn = (env) => env.DB.prepare("DELETE FROM counts WHERE name = 'unfinished'").run().catch(console.error);

const isOurs = (env, email) => (env.OUR_PEOPLE ?? "").toLowerCase().split(",").map((one) => one.trim()).filter(Boolean).some((one) => (one.startsWith("@") ? email.endsWith(one) : email === one));

/** What a checked Ouro sign-in means here: `{ account, ours, closed }` for someone with a desk, `{ taken: true }` when another way in already has this address, or `{ newcomer }` to hand to `makeDesk`. */
export async function whoIs(env, { tid, oid, email }) {
  const known = await env.DB.prepare("SELECT account, ours, closed FROM ways_in JOIN accounts ON id = account WHERE tenant = ? AND person = ?").bind(tid, oid).first();
  if (known) return known;
  const address = email?.trim().toLowerCase();
  const hidden = address ? await code(env, `email ${address}`) : null;
  if (hidden && (await env.DB.prepare("SELECT 1 FROM ways_in WHERE email = ?").bind(hidden).first())) return { taken: true };
  return { newcomer: { tid, oid, email: hidden, ours: Boolean(address) && isOurs(env, address) } };
}

/** Makes a newcomer's desk and answers as `whoIs` does, or `{ refused }` with `closed` (sign-ups aren't open) or `busy` (too many new desks from one network today). */
export async function makeDesk(env, { tid, oid, email, ours }, request) {
  if (env.SIGN_UPS !== "open" && !ours) return { refused: "closed" };
  // A phone network or an office shares one address, and an IPv6 home has 2^64 of them.
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const [start, end] = ip.split("::").map((half) => half.split(":").filter(Boolean));
  const network = ip.includes(":") ? [...start, ...Array(end ? 8 - start.length - end.length : 0).fill("0"), ...(end ?? [])].slice(0, 4).join(":") : ip;
  if ((await timesToday(env, `network ${network}`)) > NEW_DESKS) return { refused: "busy" };
  const account = crypto.randomUUID();
  const [added] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO ways_in VALUES (?, ?, ?, ?)").bind(tid, oid, account, email),
    // Pressing the button twice makes one desk.
    env.DB.prepare("INSERT INTO accounts (id, ours, created, last) SELECT ?1, ?2, ?3, ?3 WHERE EXISTS (SELECT 1 FROM ways_in WHERE account = ?1)").bind(account, Number(ours), day()),
  ]);
  if (added.meta.changes) await count(env, ours, "desk_made");
  return whoIs(env, { tid, oid });
}

/** The desk a token is for, or null once it was closed or signed out everywhere after `since`. */
export async function openAccount(env, { account, since }) {
  const row = await env.DB.prepare("SELECT ours, created, last, saved, sent, signed_out_at, closed, name FROM accounts WHERE id = ?").bind(account).first();
  return row && !row.closed && since > row.signed_out_at ? { ...row, id: account } : null;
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
export async function savedNote(env, { ours }, { id, handle }, { bytes, commit }) {
  const table = handle ? "spaces" : "accounts";
  const [first] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${table} SET saved = 1 WHERE id = ? AND saved = 0`).bind(id),
    env.DB.prepare(`UPDATE ${table} SET bytes = ?, sent = ? WHERE id = ?`).bind(bytes, commit, id),
  ]);
  await Promise.all([count(env, ours, "save"), first.meta.changes && !handle && count(env, ours, "first_save")]);
}

/** How many times `what` has happened today, this one included. */
export async function timesToday(env, what) {
  const { count: times } = await env.DB.prepare("INSERT INTO limits VALUES (?, 1, ?) ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count").bind(await code(env, `${what} ${day()}`), Date.now() + DAY).first();
  return times;
}

export const forgetOld = (env) => env.DB.batch(["limits", "invitations"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE ends < ?`).bind(Date.now())));
