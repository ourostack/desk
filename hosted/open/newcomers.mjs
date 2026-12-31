// Sets up Microsoft's question about each newcomer (src/newcomers.js) for one sign-in app, and leaves the shared sign-up flow alone.
//
//   node newcomers.mjs app          makes the app the question is addressed to and prints its id, for ENTRA_NEWCOMERS
//   node newcomers.mjs on           starts the question, once that is deployed
//   node newcomers.mjs off          stops it: new sign-ins then have no daily limit, and new desks still do
//
// It works on the tenant and app in wrangler.jsonc, unless TENANT, CLIENT and SERVICE name others. It needs `az` signed in as the tenant's admin.
// az may not write Microsoft's event settings, so `on` and `off` make their own admin app and delete it at the end. Any of them is safe to run again.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { setTimeout as wait } from "node:timers/promises";

const vars = Object.fromEntries([...readFileSync(new URL("wrangler.jsonc", import.meta.url), "utf8").matchAll(/"(ENTRA_TENANT|ENTRA_CLIENT|PUBLIC_URL)": "([^"]+)"/g)].map(([, name, value]) => [name, value]));
const { TENANT = vars.ENTRA_TENANT, CLIENT = vars.ENTRA_CLIENT, SERVICE = vars.PUBLIC_URL } = process.env;
const host = new URL(SERVICE).host;
const NAME = `Ouro newcomers ${host}`;
const HELPER = `${NAME} setup`;
const failure = (code, sentence) => new Error(`${code}: ${sentence}`);
const GRAPH = "https://graph.microsoft.com";
const GRAPH_APP = "00000003-0000-0000-c000-000000000000";
const RIGHTS = ["CustomAuthenticationExtension.ReadWrite.All", "EventListener.ReadWrite.All", "Application.Read.All"];
const RECEIVE = "CustomAuthenticationExtension.Receive.Payload";

// Node gives each address 250 ms to connect, which a slow connection can miss every time. A time given to Node on the command line or in NODE_OPTIONS stays.
if (!/network.family.autoselection.attempt.timeout/.test([...process.execArgv, process.env.NODE_OPTIONS].join(" "))) setDefaultAutoSelectFamilyAttemptTimeout(5_000);

// Whether a request failed before it had a connection to go out on. Several addresses may have been tried, and then all of them must have.
const unconnected = ({ errors, code, syscall, message }) =>
  errors?.length ? errors.every(unconnected) : code === "UND_ERR_CONNECT_TIMEOUT" || syscall === "connect" || syscall === "getaddrinfo" || (code === "ECONNRESET" && /before secure TLS connection was established/.test(message));

// A request that never got connected did nothing, so even a POST is sent again. After any other failure it may have arrived, so it isn't.
// A POST stops at a redirect, because the first address has had it. Anything else can follow one, and does no harm twice.
async function send(url, options) {
  const { host } = new URL(url);
  for (let tries = 6; ; await wait(5_000)) {
    try {
      return await fetch(url, { ...options, redirect: options.method === "POST" ? "manual" : "follow" });
    } catch (error) {
      if (!unconnected(error.cause ?? {})) throw error;
      const why = error.cause.code ?? error.cause.message;
      if (--tries <= 0) throw failure("no-connection", `${host} couldn't be reached (${why}). Check this machine's connection, then run this again.`);
      if (tries === 5) console.error(`Couldn't connect to ${host} (${why}). Trying again for a while.`);
    }
  }
}

// Microsoft turned the request down, so it did nothing. After a redirect or a failure on Microsoft's side, it may have worked.
const refused = ({ status }) => status >= 400 && status < 500;

// Something made a moment ago can be missing for a while, so a call that uses it is tried again. A POST is only when it was turned down.
async function call(token, method, path, body, tries = 1) {
  for (;;) {
    const response = await send(`${GRAPH}/${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await response.text();
    if (response.ok) return text ? JSON.parse(text) : null;
    if (--tries <= 0 || (method === "POST" && !refused(response))) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
    await wait(12_000);
  }
}

const az = execFileSync("az", ["account", "get-access-token", "--tenant", TENANT, "--resource-type", "ms-graph", "--query", "accessToken", "-o", "tsv"], { encoding: "utf8" }).trim();
const all = async (kind, name) => (await call(az, "GET", `v1.0/${kind}?$filter=${encodeURIComponent(`displayName eq '${name}'`)}`)).value;
const named = async (kind, name) => (await all(kind, name))[0];
const [graph] = (await call(az, "GET", `v1.0/servicePrincipals?$filter=${encodeURIComponent(`appId eq '${GRAPH_APP}'`)}`)).value;
const right = (name) => graph.appRoles.find(({ value }) => value === name).id;

async function makeApp(name, settings = () => ({}), rights) {
  const app = (await named("applications", name)) ?? (await call(az, "POST", "v1.0/applications", { displayName: name, signInAudience: "AzureADMyOrg" }));
  await call(az, "PATCH", `v1.0/applications/${app.id}`, { displayName: name, ...settings(app) }, 5);
  const own = (await named("servicePrincipals", name)) ?? (await call(az, "POST", "v1.0/servicePrincipals", { appId: app.appId }, 10));
  const have = (await call(az, "GET", `v1.0/servicePrincipals/${own.id}/appRoleAssignments`, undefined, 5)).value.map(({ appRoleId }) => appRoleId);
  for (const id of rights.map(right)) if (!have.includes(id)) await call(az, "POST", `v1.0/servicePrincipals/${own.id}/appRoleAssignments`, { principalId: own.id, resourceId: graph.id, appRoleId: id }, 10);
  return app;
}

const addressed = () =>
  makeApp(NAME, ({ appId }) => ({ identifierUris: [`api://${host}/${appId}`], api: { requestedAccessTokenVersion: 2 }, requiredResourceAccess: [{ resourceAppId: GRAPH_APP, resourceAccess: [{ id: right(RECEIVE), type: "Role" }] }] }), [RECEIVE]);

// Runs `work` with a token that may write event settings.
async function asAdmin(work) {
  // By name, so that one an interrupted run left behind goes too.
  let made;
  const remove = async () => {
    const app = made ?? (await named("applications", HELPER));
    if (!app) throw new Error("It wasn't found, but Microsoft can take a while to list a new app.");
    const own = await named("servicePrincipals", HELPER);
    await call(az, "DELETE", `v1.0/applications/${app.id}`, undefined, 5);
    // Both only move to the deleted items, rights and all, so they go from there too, with any an earlier run left.
    const gone = new Set([app, own].filter(Boolean).map(({ id }) => id));
    for (const kind of ["application", "servicePrincipal"]) for (const { id } of await all(`directory/deletedItems/microsoft.graph.${kind}`, HELPER)) gone.add(id);
    for (const id of gone) await call(az, "DELETE", `v1.0/directory/deletedItems/${id}`, undefined, 10);
  };
  let tidying;
  const tidy = () => (tidying ??= remove().catch((error) => { console.error(failure("setup-app-left", `The app "${HELPER}" may still be there, and it can change sign-in events. Run this again, or delete it.\n${error.message}`).message); process.exitCode = 1; }));
  process.once("SIGINT", () => tidy().finally(() => process.exit(130)));
  console.error("Setting up. This can take a few minutes.");
  try {
    const app = await makeApp(HELPER, (app) => ((made = app), {}), RIGHTS);
    const { secretText } = await call(az, "POST", `v1.0/applications/${app.id}/addPassword`, { passwordCredential: { displayName: "one hour", endDateTime: new Date(Date.now() + 3_600_000).toISOString() } }, 5);
    const body = new URLSearchParams({ client_id: app.appId, client_secret: secretText, scope: `${GRAPH}/.default`, grant_type: "client_credentials" });
    for (let tries = 25; tries; tries -= 1) {
      const response = await send(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, { method: "POST", body });
      if (!response.ok && !refused(response)) throw new Error(`POST oauth2/v2.0/token: ${response.status}`);
      const { access_token: token } = await response.json();
      const { roles = [] } = token ? JSON.parse(Buffer.from(token.split(".")[1], "base64url")) : {};
      if (RIGHTS.every((name) => roles.includes(name))) return await work(token);
      await wait(12_000);
    }
    throw failure("no-rights", "The setup app never got its rights. Run this again.");
  } finally {
    await tidy();
  }
}

const EXTENSIONS = "beta/identity/customAuthenticationExtensions";
const LISTENERS = "beta/identity/authenticationEventListeners";
async function found(token) {
  const extension = (await call(token, "GET", EXTENSIONS)).value.find(({ displayName }) => displayName === NAME);
  const listeners = (await call(token, "GET", LISTENERS)).value;
  return { extension, listener: extension && listeners.find(({ handler }) => handler?.customExtension?.id === extension.id) };
}

async function remove(token, { extension, listener }) {
  if (listener) await call(token, "DELETE", `${LISTENERS}/${listener.id}`);
  if (extension) await call(token, "DELETE", `${EXTENSIONS}/${extension.id}`, undefined, 5);
}

async function on(token) {
  const { appId } = (await named("applications", NAME)) ?? {};
  if (!appId) throw failure("no-app", "Run `node newcomers.mjs app` first, set ENTRA_NEWCOMERS and deploy.");
  // Until the service there expects this app, Microsoft would turn every newcomer away.
  const answer = await send(`${SERVICE}/newcomer`, { method: "POST" });
  const expects = /resource="([^"]*)"/.exec(answer.headers.get("www-authenticate") ?? "")?.[1];
  if (answer.status !== 401 || expects !== appId) throw failure("not-deployed", `${SERVICE}/newcomer answered ${answer.status} and expects ${expects ?? "no app"}, not ${appId}. Set ENTRA_NEWCOMERS to that and deploy.`);
  const resourceId = `api://${host}/${appId}`;
  const now = await found(token);
  if (now.listener && now.extension.authenticationConfiguration?.resourceId === resourceId && now.listener.conditions?.applications?.includeApplications?.some((app) => app.appId === CLIENT)) return console.log("Already on.");
  await remove(token, now);
  const extension = await call(token, "POST", EXTENSIONS, {
    "@odata.type": "#microsoft.graph.onAttributeCollectionStartCustomExtension",
    displayName: NAME,
    description: "Asks Hosted Desk whether there is room for someone new today.",
    endpointConfiguration: { "@odata.type": "#microsoft.graph.httpRequestEndpoint", targetUrl: `${SERVICE}/newcomer` },
    authenticationConfiguration: { "@odata.type": "#microsoft.graph.azureAdTokenAuthentication", resourceId },
    clientConfiguration: { timeoutInMilliseconds: 2000, maximumRetries: 1 },
  }, 5);
  await call(token, "POST", LISTENERS, {
    "@odata.type": "#microsoft.graph.onAttributeCollectionStartListener",
    conditions: { applications: { includeApplications: [{ appId: CLIENT }] } },
    handler: { "@odata.type": "#microsoft.graph.onAttributeCollectionStartCustomExtensionHandler", customExtension: { id: extension.id } },
  }, 5);
  console.log(`On. Microsoft asks ${SERVICE}/newcomer about each newcomer to the app ${CLIENT}.`);
}

async function off(token) {
  await remove(token, await found(token));
  console.log("Off. New sign-ins have no daily limit. On a day that reaches 100, people with a desk still can't add another way to sign in.");
}

const commands = { app: async () => console.log((await addressed()).appId), on: () => asAdmin(on), off: () => asAdmin(off) };
const command = commands[process.argv[2]];
if (!command) throw new Error("Say app, on or off.");
await command();
