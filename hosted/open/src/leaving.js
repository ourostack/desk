// Deletes the Ouro sign-in of someone whose desk is gone, or who never made one, unless they use it for something else. A Worker of its own (leaving.jsonc) with no web address, so that the one strangers reach never holds the right to delete people.
import { count, listed } from "./accounts.js";

const MICROSOFT = "https://graph.microsoft.com";
const GRAPH = `${MICROSOFT}/v1.0`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Microsoft keeps its list of sign-ins for seven days, and may add to it late, so nobody is deleted sooner than that.
const READ = 7 * DAY - 2 * HOUR;
const LOOK_BACK = 5 * DAY;
const LATE = 2 * DAY;
const RESTORABLE = 30 * DAY;

async function signIn(env) {
  const body = new URLSearchParams({ client_id: env.LEAVING_CLIENT, client_secret: env.LEAVING_SECRET, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" });
  const answer = await fetch(`https://login.microsoftonline.com/${env.ENTRA_TENANT}/oauth2/v2.0/token`, { method: "POST", body, signal: AbortSignal.timeout(30_000) });
  if (!answer.ok) throw new Error(`Microsoft refused the job's own sign-in: ${answer.status}`);
  const { access_token: token } = await answer.json();
  /** Null when there is no such thing. Any other failure stops what asked, so nothing is deleted on half an answer. */
  const ask = async (path, method = "GET") => {
    const response = await fetch(path.startsWith(MICROSOFT) ? path : `${GRAPH}${path}`, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Microsoft answered ${response.status} to ${method} ${path.split("?")[0].replaceAll(/[\da-f-]{36}/g, "…")}`);
    return response.status === 204 ? {} : response.json();
  };
  const all = async (path) => {
    const found = [];
    for (let next = path; next; ) {
      const page = await ask(next);
      if (!page) throw new Error("Microsoft lost a list halfway");
      found.push(...page.value);
      next = page["@odata.nextLink"];
    }
    return found;
  };
  return { ask, all };
}

/** Notes everyone who signed in, and whether to another app. Returns since when nobody could have been missed, and when each of Microsoft's two lists has a sign-in to Desk. */
async function watch(env, { all }, now) {
  const last = await env.DB.prepare("SELECT since, until FROM watched WHERE tenant = ?").bind(env.ENTRA_TENANT).first();
  // All of it each time, because what comes late can be days old.
  const from = `/auditLogs/signIns?$top=1000&$filter=createdDateTime ge ${new Date(now - READ).toISOString()}`;
  // Someone let straight in to an app, with nothing to type, can be on the second list alone, which Microsoft has only in beta. A sign-in to Desk is on both.
  const lists = await Promise.all([all(from), all(`${MICROSOFT}/beta${from} and signInEventTypes/any(t: t eq 'nonInteractiveUser')`)]);
  const times = (list) => list.map(({ createdDateTime }) => Date.parse(createdDateTime));
  const people = new Map();
  for (const { userId, appId } of lists.flat()) if (userId) people.set(userId, people.get(userId) || appId !== env.ENTRA_CLIENT);
  await env.DB.prepare("INSERT INTO seen SELECT value ->> 0, value ->> 1 FROM json_each(?) WHERE true ON CONFLICT DO UPDATE SET elsewhere = max(elsewhere, excluded.elsewhere)").bind(JSON.stringify([...people].map(([person, elsewhere]) => [person, Number(elsewhere)]))).run();
  // An empty list may be one that has stopped working, so it doesn't count as having looked.
  if (lists.some((list) => !list.length)) return { since: now, visits: [] };
  // Someone who signed in to Desk alone and has no desk is leaving too, whether they changed their mind or closed the page halfway.
  const visited = new Map();
  for (const { userId, appId, createdDateTime } of lists.flat()) if (userId && appId === env.ENTRA_CLIENT) visited.set(userId, Math.max(visited.get(userId) ?? 0, Date.parse(createdDateTime)));
  await env.DB.prepare(`INSERT INTO leaving SELECT ?1, value ->> 0, value ->> 1 FROM json_each(?2)
    WHERE NOT EXISTS (SELECT 1 FROM ways_in WHERE tenant = ?1 AND person = value ->> 0) AND NOT EXISTS (SELECT 1 FROM seen WHERE person = value ->> 0 AND elsewhere = 1)
    AND value ->> 0 NOT IN (SELECT person FROM kept UNION SELECT person FROM removed)
    ON CONFLICT DO UPDATE SET since = max(since, excluded.since)`).bind(env.ENTRA_TENANT, JSON.stringify([...visited])).run();
  // A new record starts with the oldest sign-in on both lists: nothing shows that Microsoft was keeping one before that.
  const since = last && now - last.until < LOOK_BACK - LATE ? last.since : Math.max(now - LOOK_BACK, ...lists.map((list) => times(list).reduce((a, b) => Math.min(a, b))));
  await env.DB.prepare("INSERT OR REPLACE INTO watched VALUES (?, ?, ?)").bind(env.ENTRA_TENANT, since, now).run();
  return { since, visits: lists.map((list) => times(list.filter(({ appId }) => appId === env.ENTRA_CLIENT))) };
}

const hasDesk = (env, person) => env.DB.prepare("SELECT 1 FROM ways_in WHERE tenant = ? AND person = ?").bind(env.ENTRA_TENANT, person).first();
const seen = (env, person) => env.DB.prepare("SELECT elsewhere FROM seen WHERE person = ?").bind(person).first();

/** Puts back whoever turned out to need the sign-in: they pressed "Make my desk" just as it went, or Microsoft's list showed another app only afterwards. */
async function bringBack(env, { ask }, now) {
  for (const what of ["seen WHERE person IN (SELECT person FROM removed WHERE at < ? AND failed IS NULL)", "removed WHERE at < ? AND failed IS NULL"]) await env.DB.prepare(`DELETE FROM ${what}`).bind(now - RESTORABLE).run();
  const { results } = await env.DB.prepare("SELECT person, at FROM removed WHERE person IN (SELECT person FROM ways_in WHERE tenant = ? UNION SELECT person FROM seen WHERE elsewhere = 1)").bind(env.ENTRA_TENANT).all();
  for (const { person, at } of results) {
    try {
      // Nothing to put back is fine only when they are still there, and no other run can be about to delete them.
      if (!(await ask(`/directory/deletedItems/${person}/restore`, "POST")) && !(await ask(`/users/${person}?$select=id`))) throw new Error("Microsoft no longer has someone who should be put back");
      await env.DB.prepare("DELETE FROM removed WHERE person = ? AND at < ?").bind(person, now - HOUR / 2).run();
    } catch (error) {
      console.error(error.message);
      await env.DB.prepare("UPDATE removed SET failed = ? WHERE person = ?").bind(now, person).run();
    }
  }
}

/** What to do about one person: `stay` (they use it), `unsure` (nobody can tell), or `gone`. */
async function settle(env, { ask, all }, { person, left }, { since, visits }, now) {
  if (await hasDesk(env, person)) return "stay";
  const was = await seen(env, person);
  if (was?.elsewhere) return "stay";
  const them = await ask(`/users/${person}?$select=createdDateTime,mail,identities`);
  if (!them) return "gone";
  if ([person, them.mail, ...them.identities.map(({ issuerAssignedId }) => issuerAssignedId)].some((one) => one && listed(env.KEEP_PEOPLE, one))) return "stay";
  // Roles, groups, an app they were let into or agreed to, and anything they own.
  for (const what of ["memberOf", "appRoleAssignments", "oauth2PermissionGrants", "ownedObjects"]) if ((await all(`/users/${person}/${what}`)).length) return "stay";
  // They signed in to Desk once, and somebody did just before this sign-in was given up, so a list without those has other things missing too.
  if (!was || !visits.length || !visits.every((times) => times.some((at) => at <= left && at > left - HOUR)) || !(Date.parse(them.createdDateTime) >= since)) return "unsure";
  if (await hasDesk(env, person)) return "stay";
  await env.DB.prepare("INSERT OR REPLACE INTO removed VALUES (?, ?, NULL)").bind(person, now).run();
  await ask(`/users/${person}`, "DELETE");
  await count(env, false, "sign_in_deleted");
  return "gone";
}

export async function deleteSignIns(env, now = Date.now()) {
  if (!env.KEEP_PEOPLE?.trim()) throw new Error("KEEP_PEOPLE is empty");
  const graph = await signIn(env);
  await bringBack(env, graph, now);
  const looked = await watch(env, graph, now);
  const { results } = await env.DB.prepare("SELECT person, since AS left FROM leaving WHERE tenant = ? AND since < ?").bind(env.ENTRA_TENANT, now - LATE).all();
  for (const { person, left } of results) {
    try {
      const then = await settle(env, graph, { person, left }, looked, now);
      await env.DB.batch([
        ...(then === "unsure" ? [env.DB.prepare("INSERT OR REPLACE INTO kept VALUES (?, ?)").bind(person, now)] : []),
        env.DB.prepare("DELETE FROM leaving WHERE tenant = ? AND person = ?").bind(env.ENTRA_TENANT, person),
      ]);
    } catch (error) {
      // They stay on the list for the next run. After three days Slugger is told (news.js).
      console.error(error.message);
    }
  }
}

export default { scheduled: (_event, env) => deleteSignIns(env) };
