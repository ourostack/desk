// Loaded before newcomers.mjs (`node --import`), so that it talks to a made-up tenant in this process and to nothing else.
//
// PLAN is a JSON list of { on: "METHOD part-of-the-address", how, times = 1 }: how the first `times` requests that match fail. With `every: 2`, every other one does.
// RECORD is the file that gets what was tried, what arrived and what is left in the tenant.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createPlain, getDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";

const plan = JSON.parse(process.env.PLAN ?? "[]").map((rule) => ({ times: 1, seen: 0, ...rule }));
const record = { tried: [], arrived: [] };
const RIGHTS = ["CustomAuthenticationExtension.ReadWrite.All", "EventListener.ReadWrite.All", "Application.Read.All", "CustomAuthenticationExtension.Receive.Payload"];
const QUESTION = "Ouro newcomers desk.example";
let last = 0;
const id = (kind) => `${kind}-${(last += 1)}`;
const tenant = { applications: [], servicePrincipals: [{ id: "graph", appId: "00000003-0000-0000-c000-000000000000", appRoles: RIGHTS.map((value) => ({ id: `right-${value}`, value })) }], gone: [], assigned: [], customAuthenticationExtensions: [], authenticationEventListeners: [] };
if (process.env.STARTED !== "no") tenant.applications.push({ id: "question", appId: "question-app", displayName: QUESTION });
if (process.env.STARTED === "on") {
  tenant.customAuthenticationExtensions.push({ id: "old-extension", displayName: QUESTION });
  tenant.authenticationEventListeners.push({ id: "old-listener", handler: { customExtension: { id: "old-extension" } } });
}
if (process.env.STARTED === "left") {
  tenant.applications.push({ id: "left", appId: "left-app", displayName: `${QUESTION} setup` });
  tenant.servicePrincipals.push({ id: "left-principal", appId: "left-app", displayName: `${QUESTION} setup` });
}
process.on("exit", () => writeFileSync(process.env.RECORD, JSON.stringify({ ...record, tenant })));

timers.setTimeout = async () => {};
syncBuiltinESMExports();

function answer(method, path, query, body) {
  const parts = path.split("/").slice(2);
  const [kind, one, more] = parts;
  const asked = /^(\w+) eq '(.*)'$/.exec(query.get("$filter") ?? "");
  const listed = (list) => ({ value: asked ? list.filter((item) => item[asked[1]] === asked[2]) : list });
  if (path.endsWith("/token")) {
    const own = tenant.servicePrincipals.find(({ appId }) => appId === new URLSearchParams(body).get("client_id"));
    const roles = tenant.assigned.filter(({ principalId }) => principalId === own.id).map(({ appRoleId }) => appRoleId.replace("right-", ""));
    return { access_token: `x.${Buffer.from(JSON.stringify({ roles })).toString("base64url")}.x` };
  }
  const given = body && JSON.parse(body);
  if (parts[0] === "directory") {
    if (method === "GET") return listed(tenant.gone.filter(({ kind: was }) => parts[2] === `microsoft.graph.${was}`));
    tenant.gone = tenant.gone.filter((item) => item.id !== parts[2]);
    return null;
  }
  if (parts[0] === "identity") {
    if (method === "GET") return listed(tenant[one]);
    if (method === "POST") { const made = { id: id(one), ...given }; tenant[one].push(made); return made; }
    tenant[one] = tenant[one].filter((item) => item.id !== more);
    return null;
  }
  if (more === "appRoleAssignments") {
    if (method === "POST") tenant.assigned.push(given);
    return method === "GET" ? { value: tenant.assigned.filter(({ principalId }) => principalId === one) } : given;
  }
  if (more === "addPassword") return { secretText: "made-up" };
  if (method === "GET") return listed(tenant[kind]);
  if (method === "PATCH") return null;
  if (method === "POST") {
    const made = kind === "applications" ? { id: id("app"), appId: id("client"), displayName: given.displayName } : { id: id("principal"), appId: given.appId, displayName: tenant.applications.find(({ appId }) => appId === given.appId).displayName };
    tenant[kind].push(made);
    return made;
  }
  const { appId } = tenant.applications.find((item) => item.id === one);
  for (const [from, was] of [["applications", "application"], ["servicePrincipals", "servicePrincipal"]]) {
    tenant.gone.push(...tenant[from].filter((item) => item.appId === appId).map((item) => ({ ...item, kind: was })));
    tenant[from] = tenant[from].filter((item) => item.appId !== appId);
  }
  return null;
}

const microsoft = createServer(async (request, response) => {
  let body = "";
  for await (const part of request) body += part;
  const { pathname, searchParams } = new URL(request.url, "http://microsoft");
  const how = searchParams.has("moved") ? undefined : request.headers["x-how"];
  record.arrived.push(`${request.method} ${pathname}`);
  if (how === "refused by Microsoft") return response.writeHead(503).end("{}");
  if (how === "turned down") return response.writeHead(404).end("{}");
  if (how === "moved nearby") return response.writeHead(307, { location: `${request.url}${request.url.includes("?") ? "&" : "?"}moved` }).end();
  if (how === "moved") return response.writeHead(307, { location: closed }).end();
  const said = pathname === "/newcomer" ? null : answer(request.method, pathname, searchParams, body);
  if (how === "lost after it arrived") return request.socket.destroy();
  if (pathname === "/newcomer") return response.writeHead(401, { "www-authenticate": 'Bearer resource="question-app"' }).end();
  if (said) response.end(JSON.stringify(said));
  else response.writeHead(204).end();
});
// Hangs up on everyone, before any TLS.
const rude = createPlain((socket) => socket.on("error", () => {}).resume().end());
const shut = createPlain();
for (const server of [microsoft, rude, shut]) {
  server.on("connection", (socket) => socket.unref());
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  server.unref();
}
const closed = `http://127.0.0.1:${shut.address().port}/`;
await new Promise((done) => shut.close(done));

const real = globalThis.fetch;
const failed = (cause) => { throw new TypeError("fetch failed", { cause }); };
const error = (code, more) => Object.assign(new Error(code), { code, ...more });
const failures = {
  // Real ones, from this machine to itself.
  "port closed": () => real(closed),
  "cut before TLS": () => real(`https://127.0.0.1:${rude.address().port}/`),
  // As Node reports them, because making one takes a slow network.
  "every address timed out": () => failed(Object.assign(new AggregateError([error("ETIMEDOUT", { syscall: "connect" }), error("ENETUNREACH", { syscall: "connect" })]), { code: "ETIMEDOUT" })),
  "connect timed out": () => failed(error("UND_ERR_CONNECT_TIMEOUT")),
  "name not found": () => failed(error("EAI_AGAIN", { syscall: "getaddrinfo" })),
  // These leave open whether the request arrived.
  "read timed out": () => failed(error("ETIMEDOUT", { syscall: "read" })),
  "one address got further": () => failed(Object.assign(new AggregateError([error("ETIMEDOUT", { syscall: "connect" }), error("ECONNRESET", { syscall: "read" })]), { code: "ETIMEDOUT" })),
  "answer timed out": () => failed(error("UND_ERR_HEADERS_TIMEOUT")),
  "reset": () => failed(error("ECONNRESET", { syscall: "read" })),
  "no reason": () => { throw new TypeError("fetch failed"); },
};
globalThis.fetch = async (url, options = {}) => {
  const { pathname, search } = new URL(url);
  const method = options.method ?? "GET";
  const asked = `${method} ${decodeURIComponent(pathname + search)}`;
  record.tried.push(asked);
  record.eachAddress = getDefaultAutoSelectFamilyAttemptTimeout();
  let how;
  for (const rule of plan) {
    const [verb, ...part] = rule.on.split(" ");
    if ((verb !== "*" && verb !== method) || !asked.includes(part.join(" "))) continue;
    rule.seen += 1;
    if (rule.every ? rule.seen % rule.every !== 0 : rule.seen <= rule.times) how ??= rule.how;
  }
  if (failures[how]) return failures[how]();
  return real(`http://127.0.0.1:${microsoft.address().port}${pathname}${search}`, { ...options, headers: { ...options.headers, ...(how && { "x-how": how }) } });
};
