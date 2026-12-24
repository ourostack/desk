// Deletes the Ouro sign-in of someone whose desk is gone, unless they use it for something else. A Worker of its own (leaving.jsonc) with no web address, so that the one strangers reach never holds the right to delete people.
import { count } from "./accounts.js";

const GRAPH = "https://graph.microsoft.com/v1.0";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Microsoft keeps its list of sign-ins for seven days, and may add to it late.
const LOOK_BACK = 5 * DAY;
const LATE = 2 * DAY;
const WAIT = 3 * HOUR;

async function signIn(env) {
  const body = new URLSearchParams({ client_id: env.LEAVING_CLIENT, client_secret: env.LEAVING_SECRET, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" });
  const answer = await fetch(`https://login.microsoftonline.com/${env.ENTRA_TENANT}/oauth2/v2.0/token`, { method: "POST", body, signal: AbortSignal.timeout(30_000) });
  if (!answer.ok) throw new Error(`Microsoft refused the job's own sign-in: ${answer.status}`);
  const { access_token: token } = await answer.json();
  /** Null when there is no such thing. Any other failure stops what asked, so nothing is deleted on half an answer. */
  const ask = async (path, method = "GET") => {
    const response = await fetch(path.startsWith(GRAPH) ? path : `${GRAPH}${path}`, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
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

/** Notes everyone who signed in to another app since the last look, and returns since when nobody could have been missed. */
async function watch(env, { all }, now) {
  const last = await env.DB.prepare("SELECT since, until FROM watched WHERE tenant = ?").bind(env.ENTRA_TENANT).first();
  const unbroken = last && now - last.until < LOOK_BACK - LATE;
  const from = unbroken ? last.until - LATE : now - LOOK_BACK;
  const seen = await all(`/auditLogs/signIns?$top=1000&$filter=createdDateTime ge ${new Date(from).toISOString()}`);
  const elsewhere = new Set(seen.filter(({ appId }) => appId !== env.ENTRA_CLIENT).map(({ userId }) => userId));
  const since = unbroken ? last.since : from;
  await env.DB.batch([
    ...[...elsewhere].map((person) => env.DB.prepare("INSERT OR IGNORE INTO elsewhere VALUES (?)").bind(person)),
    env.DB.prepare("INSERT OR REPLACE INTO watched VALUES (?, ?, ?)").bind(env.ENTRA_TENANT, since, now),
  ]);
  return since;
}

const hasDesk = (env, person) => env.DB.prepare("SELECT 1 FROM ways_in WHERE tenant = ? AND person = ?").bind(env.ENTRA_TENANT, person).first();

/** Someone can press "Make my desk" just as their sign-in goes. Microsoft keeps it for 30 days, so it's put back. */
async function bringBack(env, { ask, all }) {
  for (const { id } of await all("/directory/deletedItems/microsoft.graph.user?$select=id")) if (await hasDesk(env, id)) await ask(`/directory/deletedItems/${id}/restore`, "POST");
}

/** What to do about one person: `stay` (they use it), `unsure` (nobody can tell), or `gone`. */
async function settle(env, { ask, all }, person, since) {
  if (await hasDesk(env, person)) return "stay";
  if (await env.DB.prepare("SELECT 1 FROM elsewhere WHERE person = ?").bind(person).first()) return "stay";
  const them = await ask(`/users/${person}?$select=createdDateTime,mail,identities`);
  if (!them) return "gone";
  const addresses = [them.mail, ...them.identities.map(({ issuerAssignedId }) => issuerAssignedId)].map((one) => one?.toLowerCase());
  if (env.KEEP_PEOPLE.toLowerCase().split(",").some((one) => one.trim() && addresses.includes(one.trim()))) return "stay";
  // Roles, groups, an app they were let into or agreed to, and anything they own.
  for (const what of ["memberOf", "appRoleAssignments", "oauth2PermissionGrants", "ownedObjects"]) if ((await all(`/users/${person}/${what}`)).length) return "stay";
  if (!(Date.parse(them.createdDateTime) >= since)) return "unsure";
  if (await hasDesk(env, person)) return "stay";
  await ask(`/users/${person}`, "DELETE");
  await count(env, false, "sign_in_deleted");
  return "gone";
}

export async function deleteSignIns(env, now = Date.now()) {
  const graph = await signIn(env);
  const since = await watch(env, graph, now);
  await bringBack(env, graph);
  const { results } = await env.DB.prepare("SELECT person FROM leaving WHERE tenant = ? AND since < ?").bind(env.ENTRA_TENANT, now - WAIT).all();
  for (const { person } of results) {
    try {
      const then = await settle(env, graph, person, since);
      await env.DB.batch([
        ...(then === "unsure" ? [env.DB.prepare("INSERT OR IGNORE INTO kept VALUES (?, ?)").bind(person, now)] : []),
        env.DB.prepare("DELETE FROM leaving WHERE tenant = ? AND person = ?").bind(env.ENTRA_TENANT, person),
      ]);
    } catch (error) {
      // They stay on the list for the next run. After a day Slugger is told (news.js).
      console.error(error.message);
    }
  }
}

export default { scheduled: (_event, env) => deleteSignIns(env) };
