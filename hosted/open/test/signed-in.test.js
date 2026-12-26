// desk.ouro.bot once its desk has moved here: its real Worker (../../cloudflare) in front of this one, and an app that was connected before the move.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createProvider } from "../../src/auth/provider.js";
import { seal as sealed } from "../../src/auth/seal.js";
import { startService, WRANGLER } from "./service.js";

const CLOUDFLARE = fileURLToPath(new URL("../../cloudflare/", import.meta.url));
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const LIKES = `# How I like things\n\n${"- Short answers, please.\n".repeat(163)}`;
const card = (title, status, updated) => `---\nschema_version: 1\ntitle: '${title}'\nstatus: ${status}\ncreated: '2026-12-01T09:00:00Z'\nupdated: '${updated}'\ntrack: garden\n---\n\n**Next step:** Buy posts.\n`;
const FILES = {
  "AGENTS.md": LIKES,
  "LESSONS.md": "# Shelved lessons\n\n- **Post in the morning.**\n",
  "garden/track.md": "---\nschema_version: 1\nstatus: active\n---\n\n# Garden\n",
  "garden/fence/task.md": card("Mend the fence", "processing", "2026-12-02T09:00:00Z"),
  "trips/lisbon/task.md": card("Book Lisbon", "done", "2026-12-01T09:00:00Z").replace("garden", "trips"),
  "old/_archive/shed/task.md": card("Mend the shed", "done", "2026-12-01T09:00:00Z").replace("garden", "old"),
  "_meta/people.md": "# People\n\nSam knows metamarker.\n",
};
const git = (at, ...command) => execFileSync("git", ["-C", at, "-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...command], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const [signingKey, earlierKey, clientKey] = Array.from({ length: 3 }, () => randomBytes(32).toString("hex"));
let service, repository, front, address, client, tokens;

// What the container signed in with: the same provider, run here in Node with the same keys.
const container = (issuer) => createProvider({ signingKeys: [{ key: signingKey }], clientKey, issuer, resource: `${issuer}/mcp`, github: { clientId: "made-up", clientSecret: "made-up" }, allowedLogins: ["sam"], log: () => {} });

before(async () => {
  service = await startService();
  repository = service.github.make("sam/desk");
  const copy = mkdtempSync(join(tmpdir(), "desk-whole-"));
  execFileSync("git", ["init", "-q", "-b", "main", copy]);
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    writeFileSync(join(copy, path), text);
  }
  git(copy, "add", ".");
  git(copy, "commit", "-qm", "Desk");
  git(copy, "push", "-q", repository.at, "main");
  await service.rows(`INSERT INTO accounts (id, ours, created, last, name, github) VALUES ('whole', 1, '2026-12-24', '2026-12-24', 'Sam Birch', '${JSON.stringify({ installation: repository.installation, id: repository.id, name: "sam/desk" })}'); INSERT INTO links VALUES ('${createHash("sha256").update("github:77").digest("hex")}', 'whole', '')`);

  const config = join(service.store, "front.json");
  writeFileSync(config, JSON.stringify({
    name: "front", main: join(CLOUDFLARE, "worker.js"), compatibility_date: "2026-11-01", compatibility_flags: ["nodejs_compat"],
    services: [{ binding: "SIGNED_IN", service: "ouro-desk-open", entrypoint: "SignedIn" }],
    vars: { MOVED: "home desk", DESK_VERSION: "made-up-version", DESK_SIGNING_KEY_PREVIOUS: earlierKey, DESK_SIGNING_KEY_PREVIOUS_UNTIL: new Date(Date.now() + 3_600_000).toISOString(), CREW_HOST: "crew.example", DESK_PUBLIC_URL: "https://desk.example", DESK_ALLOWED_LOGINS: "sam", DESK_SIGNING_KEY: signingKey, DESK_CLIENT_KEY: clientKey, DESK_APP_ID: "1", DESK_APP_KEY_PEM: "x", DESK_APP_CLIENT_ID: "made-up", DESK_APP_CLIENT_SECRET: "made-up" },
  }));
  front = spawn(process.execPath, [WRANGLER, "dev", "--local", "-c", config, "--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0", "--persist-to", service.store], { env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_REGISTRY_PATH: join(service.store, "registry") }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let log = "";
  for (const stream of [front.stdout, front.stderr]) stream.on("data", (part) => (log += part));
  address = await new Promise((resolve, reject) => {
    front.on("message", (message) => { const { event, port } = typeof message === "string" ? JSON.parse(message) : message; if (event === "DEV_SERVER_READY") resolve(`http://127.0.0.1:${port}`); });
    front.once("close", () => reject(new Error(log)));
  });

  const old = container("https://desk.example");
  client = old.clientsStore.registerClient({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", client_name: "Claude" });
  tokens = await old.exchangeRefreshToken(client, seal("refresh"));
});
after(async () => {
  if (front && front.exitCode === null) { front.kill(); await once(front, "close"); }
  await service?.close();
});

const seal = (kind, more = {}, key = signingKey) => sealed(kind, { clientId: client.client_id, scopes: ["desk"], login: "sam", userId: 77, name: "Sam Birch", aud: "https://desk.example/mcp", ...more }, { key, ttlSec: 3600 });
const ask = (token, method, params, path = "/mcp") => fetch(`${address}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
async function call(name, args = {}, token = tokens.access_token) {
  const answer = await ask(token, "tools/call", { name, arguments: args });
  const { result } = await answer.json();
  return { text: result.content[0].text, isError: result.isError ?? false };
}
const inMain = (path) => git(repository.at, "show", `main:${path}`);

test("an app connected before the move opens the whole desk with the sign-in it has, and can renew it", async () => {
  const all = await call("desk_search");
  assert.match(all.text, /Short answers, please/);
  assert.match(all.text, /garden\/fence\/task\.md: Mend the fence/);
  assert.match((await call("desk_search", { words: "metamarker" })).text, /_meta\/people/);
  assert.equal((await ask(tokens.access_token, "tools/list", {}, "/mcp/")).status, 200);
  assert.equal((await ask(seal("access", {}, earlierKey), "tools/list")).status, 200, "while a key is being changed, the one before still opens it");
  const renewed = await fetch(`${address}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }) });
  assert.equal(renewed.status, 200, await renewed.clone().text());
  const { access_token: next, refresh_token: later } = await renewed.json();
  assert.match((await call("desk_search", { note: "LESSONS.md" }, next)).text, /Post in the morning/);
  // As the container does, which the outage check and a deploy go by.
  assert.equal(renewed.headers.get("x-desk-version"), "made-up-version");
  // Going back: what was renewed here still opens the container's side.
  const old = container("https://desk.example");
  assert.equal((await old.verifyAccessToken(next)).extra.userId, 77);
  assert.ok((await old.exchangeRefreshToken(client, later)).access_token);
});

test("nobody else gets in, and an app can sign in afresh at the same address", async () => {
  for (const [token, why] of [[undefined, "none"], ["made-up", "made up"], [seal("access", { login: "jo", userId: 78 }), "someone else's"], [seal("access", { aud: "https://other.example/mcp" }), "another place's"], [seal("refresh"), "not for this"]]) {
    const refused = await ask(token, "tools/list");
    assert.equal(refused.status, 401, why);
    assert.match(refused.headers.get("www-authenticate"), /resource_metadata="https:\/\/desk\.example\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  assert.equal((await fetch(`${service.url}/mcp`, { method: "POST", headers: { "x-desk-person": "github:77" } })).status, 401, "the entrance isn't on the web");
  assert.equal((await fetch(`${service.url}/mcp/github:77`, { method: "POST" })).status, 401);
  assert.equal((await (await fetch(`${address}/.well-known/oauth-authorization-server`)).json()).token_endpoint, "https://desk.example/token");
  const registered = await (await fetch(`${address}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", client_name: "Fresh" }) })).json();
  const page = await (await fetch(`${address}/authorize?${new URLSearchParams({ response_type: "code", client_id: registered.client_id, redirect_uri: CALLBACK, code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s" })}`)).text();
  const consent = /name="consent" value="([^"]+)"/.exec(page)[1];
  const approved = await fetch(`${address}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, body: new URLSearchParams({ consent }) });
  assert.equal(approved.status, 303);
  assert.match(approved.headers.get("location"), /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  // A made-up address doesn't get a caller a fresh limit.
  const left = async (from) => Number((await fetch(`${address}/token`, { method: "POST", headers: { "x-forwarded-for": from }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "x", client_id: "x" }) })).headers.get("ratelimit-remaining"));
  assert.equal(await left("192.0.2.1") - await left("192.0.2.2"), 1);
});

test("the tools offered are the ones that work here, and a new job is a card in one of the desk's tracks", async () => {
  const { result } = await (await ask(tokens.access_token, "tools/list")).json();
  assert.deepEqual(result.tools.map(({ name }) => name).sort(), ["desk_save", "desk_search"]);
  const job = { title: "Prune the roses", text: "Before spring.", status: "open" };
  const lost = await call("desk_save", job);
  assert.ok(lost.isError);
  assert.match(lost.text, /garden, trips/);
  assert.match((await call("desk_save", { ...job, folder: "roses" })).text, /garden, trips/);
  const saved = await call("desk_save", { ...job, folder: "garden" });
  assert.match(saved.text, /^note: garden\/prune-the-roses\/task\.md$/m);
  assert.match(inMain("garden/prune-the-roses/task.md"), /^track: garden$/m);
  assert.equal(git(repository.at, "log", "-1", "--format=%an", "main"), "Sam Birch");
  assert.match((await call("desk_save", { title: "Tell Jo", text: "Hello.", for: "Jo" })).text, /no shared spaces/);
  assert.match((await call("desk_search", { space: "Trip" })).text, /no shared spaces/);
  assert.equal((await call("desk_save", { title: "Rose names", text: "Peace, Iceberg." })).isError, false, "a note needs no track");
});

test("how they like things still saves once AGENTS.md is full", async () => {
  const saved = await call("desk_save", { note: "AGENTS.md", add: "- Always use metric." });
  assert.equal(saved.isError, false, saved.text);
  assert.match(saved.text, /^note: LESSONS\.md$/m);
  assert.match(saved.text, /AGENTS\.md is full/);
  assert.match(inMain("LESSONS.md"), /Post in the morning.*\n- Always use metric\./s);
  assert.equal(inMain("AGENTS.md"), LIKES.trim());
  // Only what was added goes there: a change to the note itself never reaches the other one.
  const long = "- ".padEnd(200, "x");
  assert.ok((await call("desk_save", { note: "AGENTS.md", find: "# How I like things", text: "# Mine", add: long })).isError);
  await call("desk_save", { note: "AGENTS.md", add: "- Always use Celsius.", status: "open" });
  assert.doesNotMatch(inMain("LESSONS.md"), /^status:|xxx/m);
});
