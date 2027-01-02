// The real Worker in Cloudflare's local simulator, a made-up Ouro sign-in, and a client that connects the way Claude does.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, createVerify, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createConnection, createServer as createRelay } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { removeTree } from "../../../tests/desk/mcp/__tests__/_remove_tree.js";
import { localRows, sqliteFiles } from "./sqlite.js";

const { SignJWT, exportJWK, generateKeyPair } = await import(pathToFileURL(createRequire(new URL("../../package.json", import.meta.url)).resolve("jose")));
const FOLDER = fileURLToPath(new URL("..", import.meta.url));
export const WRANGLER = join(FOLDER, "node_modules/wrangler/bin/wrangler.js");
export const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
/** Where an app on the person's own computer waits for its answer. */
export const HERE = "http://127.0.0.1:51999/answer";
export const KEY = "made-up-key";
export const CHECK_ADDRESS = "sign-up-check@mail.example";
export const CHECK_KEY = "made-up-check-key";
const TENANT = "00000000-0000-4000-8000-000000000001";
const CLIENT = "00000000-0000-4000-8000-000000000002";
const NEWCOMERS = "00000000-0000-4000-8000-000000000003";
const NEWS_SECRET = "made-up-news-secret";
// Nothing takes this long, and a test that waited for ever would leave no time for the ones after it.
const patience = () => AbortSignal.timeout(60_000);
const url64 = (bytes) => Buffer.from(bytes).toString("base64url");

const app = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });

// GitHub, as far as the App uses it: one person, `person`, and real Git repositories in `folder`.
function github(folder) {
  const state = { repositories: [], person: "sam", down: false, halfway: false, wholeOnly: false, asked: [], meanwhile: [], taken: [], pushes: 0, looks: [], slow: {} };
  const codes = new Set();
  const git = (request, path, query, body, response) => {
    // Without CONTENT_LENGTH, Git reads to the end. Told a length, it waits for the rest for ever, on a whole core, when this process dies halfway through a push.
    const child = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: folder, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "desk", PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "", HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "", GIT_PROTOCOL: request.headers["git-protocol"] ?? "" } });
    const parts = [];
    child.stdout.on("data", (part) => parts.push(part));
    child.on("close", async () => {
      const all = Buffer.concat(parts);
      const end = all.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(all.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ")));
      const { Status: status = "200", ...rest } = headers;
      if (path.endsWith("/git-upload-pack")) state.taken.push(all.length - end - 4);
      if (path.endsWith("/git-receive-pack")) await state.pushed?.(all.subarray(end + 4).toString());
      // What it read is as old as its answer is late.
      await delay(state.slow[path.split("/").at(-1)] ?? 0);
      response.writeHead(parseInt(status, 10), rest).end(all.subarray(end + 4));
    });
    // Git may answer without reading the whole request, and then its answer says why.
    child.stdin.on("error", () => {});
    child.stdin.end(body);
  };
  return {
    state,
    /** Makes an empty repository that is chosen for Desk, and returns it with its folder. */
    make(name, more = {}) {
      const at = join(folder, `${name}.git`);
      if (state.repositories.some((one) => one.full_name === name)) throw new Error(`There is a repository called ${name} already`);
      mkdirSync(at, { recursive: true });
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", at]);
      // As GitHub: it takes pushes, can leave files out, and sends any object by its name.
      for (const may of ["http.receivepack", "uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"]) execFileSync("git", ["-C", at, "config", may, "true"]);
      const one = { id: state.repositories.length + 100, full_name: name, private: true, size: 0, permissions: { push: true }, installation: 7, at, sends: Infinity, ...more };
      state.repositories.push(one);
      return one;
    },
    async answer(request, url, body, json, response) {
      const path = url.pathname.replace(/^\/github/, "");
      if (path === "/queued") {
        state.queued?.();
        return response.writeHead(204).end();
      }
      const key = request.headers.authorization ?? "";
      if (state.down) return json({}, 503);
      if (path === "/login/oauth/authorize") {
        const code = randomUUID();
        codes.add(code);
        return response.writeHead(302, { location: `${url.searchParams.get("redirect_uri")}?${new URLSearchParams({ code, state: url.searchParams.get("state") })}` }).end();
      }
      if (path === "/login/oauth/access_token") {
        const sent = new URLSearchParams(body.toString());
        return json(codes.delete(sent.get("code")) && sent.get("client_secret") === "made-up-github-secret" ? { access_token: `theirs-${state.person}` } : { error: "bad_verification_code" });
      }
      const mine = state.repositories.filter((one) => key === `Bearer theirs-${state.person}` && one.installation);
      if (path === "/user/installations") return json({ installations: [...new Set(mine.map(({ installation }) => installation))].map((id) => ({ id })) });
      const [, listed] = /^\/user\/installations\/(\d+)\/repositories$/.exec(path) ?? [];
      if (listed) return json({ repositories: mine.filter(({ installation }) => installation === Number(listed)) });
      const [, minted] = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path) ?? [];
      if (minted) {
        const [head, claims, signature] = key.replace("Bearer ", "").split(".");
        if (!createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(app.publicKey, signature, "base64url")) return json({}, 401);
        const wanted = JSON.parse(body.toString());
        state.asked.push(wanted);
        const repositories = state.repositories.filter((one) => one.installation === Number(minted) && wanted.repository_ids.includes(one.id));
        return repositories.length ? json({ token: `for-${repositories[0].id}`, repositories }, 201) : json({}, 422);
      }
      const [, name, rest] = /^\/([\w-]+\/[\w-]+)\.git(\/.*)$/.exec(path) ?? [];
      const one = state.repositories.find(({ full_name }) => full_name === name);
      if (!one || key !== `Basic ${btoa(`x-access-token:for-${one.id}`)}`) return json({}, 404);
      if (rest === "/git-receive-pack") state.pushes += 1;
      if (rest === "/info/refs") state.looks.push(name);
      // It lists what it has, and then the download fails.
      if (state.halfway && request.method === "POST" && rest === "/git-upload-pack") return json({}, 503);
      // Other desks (including their alarms) cannot use up this repository's downloads.
      if (rest === "/git-upload-pack" && (one.sends -= 1) < 0) return json({}, 503);
      // One that can't send only what is new.
      if (state.wholeOnly && rest === "/git-upload-pack" && body.includes("have ")) return json({}, 500);
      // What someone else does just before a save arrives, once each.
      if (rest === "/git-receive-pack") state.meanwhile.shift()?.();
      git(request, `/${name}.git${rest}`, url.search.slice(1), body, response);
    },
  };
}

// Ouro's sign-in: whoever `person` is signs in at once. It also takes the news, and keeps what it was sent.
async function outside(store) {
  const hub = github(join(store, "github"));
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const { privateKey: stranger } = await generateKeyPair("RS256");
  const codes = new Map();
  const signedUp = new Set();
  const deliveries = new Set();
  const sign = (claims, audience, forged) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(`https://${TENANT}.ciamlogin.com/${TENANT}/v2.0`).setAudience(audience).setIssuedAt().setExpirationTime("5m").sign(forged ? stranger : privateKey);
  /** Asks the Worker about someone new, as Microsoft does before it makes their sign-in. */
  const askAbout = async ({ email, identities = email ? [{ signInType: "federated", issuer: "mail", issuerAssignedId: email }] : [], ip = `10.${[...randomBytes(3)].join(".")}` }, claims = {}, audience = NEWCOMERS, forged = false) =>
    fetch(`${state.desk}/newcomer`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${await sign({ tid: TENANT, azp: "99045fe1-7639-4a75-9d4a-577b6ca3810f", ...claims }, audience, forged)}` }, body: JSON.stringify({ type: "microsoft.graph.authenticationEvent.attributeCollectionStart", data: { authenticationContext: { client: { ip } }, userSignUpInfo: { identities } } }) });
  const state = { askAbout, signedUp, person: null, news: [], newsAttempts: [], newsReplyLost: false, newsDown: false, down: false, stuck: false, asked: null, wrong: {}, forged: false, remembers: false };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://x");
    const parts = [];
    for await (const part of request) parts.push(part);
    const whole = Buffer.concat(parts);
    const body = whole.toString();
    const json = (value, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (url.pathname.startsWith("/github/")) return hub.answer(request, url, whole, json, response);
    if (state.down && !url.pathname.endsWith("/news")) return json({}, 503);
    if (url.pathname.endsWith("/keys")) return json({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256", use: "sig" }] });
    // A test can put pages of its own in place of signing in at once.
    if (state.pages && /\/(authorize|pages\/\w+)$/.test(url.pathname)) return state.pages(url, new URLSearchParams(body), response);
    if (url.pathname.endsWith("/authorize")) {
      if (state.stuck) return response.end("Microsoft's own page, with an error");
      state.asked = Object.fromEntries(url.searchParams);
      if (!signedUp.has(state.person.oid)) {
        const answer = await state.askAbout(state.person);
        const { title, message } = answer.ok ? (await answer.json()).data.actions[0] : { title: "Something went wrong" };
        if (title) return response.end(`${title}: ${message}`);
        signedUp.add(state.person.oid);
      }
      const code = randomUUID();
      codes.set(code, { ...state.asked, person: state.person });
      return response.writeHead(302, { location: `${state.asked.redirect_uri}?${new URLSearchParams({ code, state: state.asked.state })}` }).end();
    }
    if (url.pathname.endsWith("/token")) {
      const sent = new URLSearchParams(body);
      const asked = codes.get(sent.get("code"));
      codes.delete(sent.get("code"));
      if (!asked || createHash("sha256").update(sent.get("code_verifier")).digest("base64url") !== asked.code_challenge) return json({ error: "invalid_grant" }, 400);
      const claims = { tid: TENANT, nonce: asked.nonce, oid: asked.person.oid, email: asked.person.email, auth_time: Math.floor(Date.now() / 1000) - (state.remembers && asked.prompt !== "login" ? 60 : 0), ...state.wrong };
      const token = await sign(claims, CLIENT, state.forged);
      return json({ id_token: token });
    }
    const signed = request.headers["x-hub-signature-256"] === `sha256=${createHmac("sha256", NEWS_SECRET).update(body).digest("hex")}`;
    if (!signed || state.newsDown) return json({}, 503);
    const delivery = request.headers["x-desk-delivery"];
    state.newsAttempts.push(delivery);
    if (!deliveries.has(delivery)) {
      deliveries.add(delivery);
      state.news.push({ ...JSON.parse(body), delivery, event: request.headers["x-desk-event"] });
    }
    if (state.newsReplyLost) {
      state.newsReplyLost = false;
      return response.destroy();
    }
    json({ ok: true }, 202);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { state, hub, server, url: `http://127.0.0.1:${server.address().port}` };
}

export async function startService({ signUps = "open", entry } = {}) {
  // Links and OAuth grants need one origin even when the previous Worker's port is taken.
  const sockets = new Set();
  let workerPort;
  const relay = createRelay((client) => {
    if (!workerPort) return client.destroy();
    const worker = createConnection(workerPort, "127.0.0.1");
    for (const socket of [client, worker]) {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    }
    client.on("error", () => worker.destroy());
    worker.on("error", () => client.destroy());
    client.pipe(worker).pipe(client);
  });
  const store = mkdtempSync(join(tmpdir(), "desk-open-"));
  const run = (...args) => [process.execPath, [WRANGLER, ...args, "--persist-to", store], { cwd: FOLDER, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_REGISTRY_PATH: join(store, "registry") } }];
  let ouro;
  let url;
  let child;
  let closed;
  let log = "";
  let stopping;
  const stop = () => (stopping = halt());
  const halt = async () => {
    workerPort = undefined;
    for (const socket of sockets) socket.destroy();
    if (!child) return;
    const running = child;
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      running.kill(signal);
      await Promise.race([closed, delay(5000, undefined, { ref: false })]);
      if (child !== running) return;
    }
    throw new Error("The Worker didn't stop within ten seconds.");
  };
  const start = async () => {
    if (child) throw new Error("The Worker is already running.");
    const since = log.length;
    const vars = { PUBLIC_URL: url, SIGN_UPS: signUps, ENTRA_URL: ouro.url, ENTRA_TENANT: TENANT, ENTRA_CLIENT: CLIENT, ENTRA_NEWCOMERS: NEWCOMERS, NEWS_URL: `${ouro.url}/news`, KEY, CHECK_ADDRESS, CHECK_KEY, OUR_PEOPLE: "@ours.example", NEWS_SECRET, GITHUB_URL: `${ouro.url}/github`, GITHUB_API: `${ouro.url}/github`, GITHUB_CLIENT: "made-up-app", GITHUB_SECRET: "made-up-github-secret", GITHUB_KEY: app.privateKey };
    // In a file, because every program on the computer can read what a command is given.
    const settings = join(store, "settings.env");
    writeFileSync(settings, Object.entries(vars).map(([name, value]) => `${name}="${value}"\n`).join(""), { mode: 0o600 });
    const [command, args, options] = run("dev", ...(entry ? [entry] : []), "--local", "--test-scheduled", "--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0", "--local-upstream", new URL(url).host, "--upstream-protocol", "http", "--env-file", settings);
    child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    closed = new Promise((resolve) => child.once("close", () => {
      child = undefined;
      workerPort = undefined;
      resolve();
    }));
    child.on("error", (error) => (log += error.message));
    child.on("message", (message) => {
      if (typeof message === "string") {
        try { message = JSON.parse(message); } catch { return; }
      }
      if (message?.event === "DEV_SERVER_READY" && Number.isInteger(message.port)) workerPort = message.port;
    });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (log += part));
    const signal = AbortSignal.timeout(60_000);
    while (child && !signal.aborted) {
      if (workerPort && await fetch(`${url}/nothing`, { signal }).then(({ status }) => status === 404, () => false)) return;
      await delay(250);
    }
    await stop();
    throw new Error(`The Worker didn't start:\n${log.slice(since).slice(-3000)}`);
  };
  // A run that fails or is stopped halfway takes its simulator with it.
  const kill = () => child?.kill();
  const quit = () => process.exit(1);
  process.once("exit", kill);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, quit);
  const close = async () => {
    relay.close();
    ouro?.server.close();
    ouro?.server.closeAllConnections();
    await stop();
    process.off("exit", kill);
    for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, quit);
    await removeTree(store);
  };
  const sqlite = (folder, find) => {
    for (const file of sqliteFiles(store, folder)) {
      const db = new DatabaseSync(file);
      try {
        if (find(db)) return;
      } finally {
        db.close();
      }
    }
    throw new Error(`Nothing found in ${folder}`);
  };
  try {
    ouro = await outside(store);
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const { address, port } = relay.address();
    url = ouro.state.desk = `http://${address}:${port}`;
    execFileSync(...run("d1", "migrations", "apply", "ouro-desk-open", "--local"));
    await start();
  } catch (error) {
    await close();
    throw error;
  }
  const { answer } = ouro.hub;
  return {
    url,
    store,
    ouro: ouro.state,
    github: ouro.hub,
    log: () => log,
    start,
    stop,
    tick: () => fetch(`${url}/__scheduled?cron=*`),
    /** Rows from the service's database, the way we would look ourselves. */
    rows: localRows(store, async (sql) => {
      const { stdout } = await promisify(execFile)(...run("d1", "execute", "ouro-desk-open", "--local", "--json", "--command", sql));
      return JSON.parse(stdout)[0].results;
    }),
    /** Runs `change` on the one desk whose store has a note with `words`. The service must be stopped. */
    damage(words, change) {
      const theirs = [];
      for (const file of sqliteFiles(store, "do")) {
        const db = new DatabaseSync(file);
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'notes'").get().n && db.prepare("SELECT count(*) AS n FROM notes WHERE body LIKE ?").get(`%${words}%`).n) theirs.push(db);
        else db.close();
      }
      try {
        if (theirs.length !== 1) throw new Error(theirs.length ? `${theirs.length} desks have "${words}", so nothing says which one is meant` : "Nothing found in do");
        change(theirs[0]);
      } finally {
        for (const db of theirs) db.close();
      }
    },
    /** Runs `change` on each desk's store until it answers true. The service must be stopped. */
    stores: (change) => sqlite("do", (db) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'facts'").get() && change(db)),
    /** Keeps every desk's store as it is now, and returns what puts them back to it. The service must be stopped for both. */
    keepStores() {
      const [stores, kept] = [join(store, "v3/do"), join(store, "kept")];
      cpSync(stores, kept, { recursive: true });
      return () => {
        rmSync(stores, { recursive: true });
        cpSync(kept, stores, { recursive: true });
      };
    },
    /** For before each test, so that one that failed halfway leaves nothing stopped or refused for the next. */
    async renew() {
      Object.assign(ouro.hub, { answer });
      Object.assign(ouro.hub.state, { down: false, halfway: false, wholeOnly: false, slow: {} });
      await stopping?.catch(() => {});
      if (!child) await start();
    },
    close,
  };
}

// A browser with cookies, which says when it opens a page, on a network of its own unless it's given one. It stops at the first page or at an address outside the service, and can post a page's form.
export function browser(service, network = `10.${[...randomBytes(3)].join(".")}`) {
  const cookies = new Map();
  const visit = async (address, init = {}) => {
    const response = await fetch(address, { redirect: "manual", signal: patience(), ...init, headers: { "sec-fetch-dest": "document", ...init.headers, "cf-connecting-ip": network, cookie: [...cookies].map((one) => one.join("=")).join("; ") } });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
      if (value && !/max-age=0/i.test(line)) cookies.set(name, value);
      else cookies.delete(name);
    }
    const to = response.headers.get("location") && new URL(response.headers.get("location"), address).href;
    if (to?.startsWith("https://") || to?.startsWith(HERE)) return { left: new URL(to) };
    if (to) return visit(to);
    return { status: response.status, headers: response.headers, html: await response.text(), address };
  };
  // A browser says where a button was pressed, unless the page asks for no referrer.
  const press = (page, label, typed = {}) => {
    // The form that holds the button.
    const html = page.html.split("<form ").slice(1).find((one) => one.split("</form>")[0].includes(`>${label}</button>`))?.split("</form>")[0];
    if (!html) throw new Error(`There is no "${label}" button on: ${page.html}`);
    const [, action] = /action="([^"]+)"/.exec(html);
    const fields = [...html.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value.replaceAll("&quot;", '"')]);
    const [, attributes] = [...html.matchAll(/<button([^>]*)>([^<]*)</g)].find((one) => one[2] === label);
    const [, name, value] = / name="(\w+)" value="([^"]*)"/.exec(attributes) ?? [];
    return visit(new URL(action.replaceAll("&amp;", "&"), service.url).href, { method: "POST", body: new URLSearchParams([...fields, ...Object.entries(typed).filter(([, value]) => value), ...(name ? [[name, value]] : [])]), headers: { origin: page.headers.get("referrer-policy") === "no-referrer" ? "null" : service.url } });
  };
  return { visit, press, cookies };
}

/** A client that has registered, with the address its person opens to connect. */
export async function client(service, redirect = CLAUDE) {
  const registered = await fetch(`${service.url}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
  const { client_id: id } = await registered.json();
  const verifier = url64(randomBytes(32));
  const query = { response_type: "code", client_id: id, redirect_uri: redirect, scope: "desk", state: "claude-state", resource: `${service.url}/mcp`, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
  const token = async (body) => {
    const response = await fetch(`${service.url}/token`, { method: "POST", body: new URLSearchParams({ client_id: id, resource: `${service.url}/mcp`, ...body }) });
    return { status: response.status, ...(await response.json()) };
  };
  return { address: `${service.url}/authorize?${new URLSearchParams(query)}`, exchange: (code) => token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }), refresh: (refresh_token) => token({ grant_type: "refresh_token", refresh_token }) };
}

export async function rpc(service, token, method, params) {
  const response = await fetch(`${service.url}/mcp`, { method: "POST", signal: patience(), headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: response.status, ...(response.status === 200 ? await response.json() : { body: await response.text() }) };
}

export const person = (email = `${randomUUID()}@example.com`) => ({ oid: randomUUID(), email });

/** Signs `who` in from a fresh browser and a fresh client, making their desk if they have none, and returns their tools. */
export async function connect(service, who, network, redirect) {
  const app = await client(service, redirect);
  const web = browser(service, network);
  service.ouro.person = who;
  let page = await web.press(await web.visit(app.address), "Continue");
  if (page.html?.includes("Make my desk")) page = await web.press(page, "Make my desk");
  if (page.html?.includes("Connect this desk to ")) page = await web.press(page, "Connect");
  if (!page.left) throw new Error(`Not connected: ${page.html}`);
  const tokens = await app.exchange(page.left.searchParams.get("code"));
  const call = async (name, args) => {
    const { result, ...rest } = await rpc(service, tokens.access_token, "tools/call", { name, arguments: args });
    if (!result) throw new Error(JSON.stringify(rest));
    const text = result.content[0].text;
    return { text, isError: result.isError ?? false, note: /^note: (.+)$/m.exec(text)?.[1], version: /^version: (.+)$/m.exec(text)?.[1] };
  };
  return { tokens, app, save: (args) => call("desk_save", args), search: (args = {}) => call("desk_search", args), call };
}
