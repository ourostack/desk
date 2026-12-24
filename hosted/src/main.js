// Starts the hosted Desk gateway from its environment: clones the desk,
// serves installation tokens to Git, and relays each person's tool calls to
// their Desk child (`node <plugin>/mcp/index.js --root <clone>`).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProvider } from "./auth/provider.js";
import { fingerprint } from "./auth/seal.js";
import { createRedirectPolicy } from "./auth/redirects.js";
import { createDiscovery, createEntraSignIn, createInvites, DISCOVERY_TIMEOUT_MS } from "./auth/entra.js";
import { createD1Store } from "./accounts/d1-store.js";
import { createAccountCache } from "./accounts/cache.js";
import { httpD1Client } from "./d1-client.js";
import { ensureClone, runGit } from "./clone.js";
import { installationToken } from "./github-app.js";
import { createLinksApp, memberAuthor } from "./links.js";
import { createRelay } from "./relay.js";
import { createApp, createDeepHealth } from "./server.js";
import { serveTokens } from "./token-socket.js";
import { ISO_TIME, isSet, keySetting, readIdentity } from "./identity-config.js";

export const NOT_SET_UP = "Hosted Desk is not set up yet: its GitHub App is missing.";
const APP_SETTINGS = ["DESK_APP_ID", "DESK_APP_KEY_FILE", "DESK_APP_CLIENT_ID", "DESK_APP_CLIENT_SECRET"];
// The only parts of the gateway's own environment a Git or Desk child gets.
// The two Git config locations let whoever starts the gateway pin which Git
// config every child reads (the end-to-end test uses them to stay hermetic).
const PASSED_THROUGH = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];

// The gh shim's directory, put first on a Desk child's PATH.
const SHIM_DIR = fileURLToPath(new URL("../bin", import.meta.url));

const log = (message) => process.stderr.write(`desk-hosted: ${message}\n`);

// The signing-key ring and the client key (spec item 15). Codes and tokens
// are sealed with DESK_SIGNING_KEY; during a rollover DESK_SIGNING_KEY_PREVIOUS
// is still accepted until DESK_SIGNING_KEY_PREVIOUS_UNTIL (an ISO time). Client
// ids are sealed with DESK_CLIENT_KEY, which falls back to DESK_SIGNING_KEY
// only while there is no previous key: that is how the gateway ran before, and
// a rotation that silently re-keyed clients would void every registration.
function readKeys(env) {
  const signing = keySetting(env, "DESK_SIGNING_KEY");
  if (!signing) throw new Error("DESK_SIGNING_KEY must be set: it signs every code and token.");
  const previous = keySetting(env, "DESK_SIGNING_KEY_PREVIOUS");
  const client = keySetting(env, "DESK_CLIENT_KEY");
  const signingKeys = [{ key: signing }];
  if (previous) {
    const until = env.DESK_SIGNING_KEY_PREVIOUS_UNTIL;
    if (!ISO_TIME.test(until ?? "") || Number.isNaN(Date.parse(until))) {
      throw new Error("DESK_SIGNING_KEY_PREVIOUS needs DESK_SIGNING_KEY_PREVIOUS_UNTIL, the ISO time until which it is accepted.");
    }
    if (!client) throw new Error("DESK_SIGNING_KEY_PREVIOUS is set but DESK_CLIENT_KEY is not; set DESK_CLIENT_KEY to the key that sealed today's clients.");
    signingKeys.push({ key: previous, until: Date.parse(until) });
  }
  return { signingKeys, clientKey: client ?? signing, clientKeyFrom: client ? "DESK_CLIENT_KEY" : "DESK_SIGNING_KEY" };
}

// What the gateway logs about its keys at start, which key operations compare
// with their own reads: fingerprints only, never a key. `client-from` names
// where the client key came from, because before a rotation an explicit
// DESK_CLIENT_KEY and the fallback have the same fingerprint. `until` shows
// how long the previous key stays accepted. `revision` is the Container App
// revision (Azure sets CONTAINER_APP_REVISION), so a script reads the line of
// the revision it restarted, not an older one. With the Ouro tenant, `entra` is the fingerprint of the Entra client
// secret this revision read, so a secret rotation can tell the new secret from the old before deleting the old one.
export function keysStartupLine({ signingKeys, clientKey, clientKeyFrom, revision, identity }) {
  const [current, previous] = signingKeys;
  const previousPart = previous ? `${fingerprint(previous.key)} until ${new Date(previous.until).toISOString()}` : "none";
  const entraPart = identity?.clientSecret ? ` entra ${fingerprint(identity.clientSecret)}` : "";
  return `keys: signing ${fingerprint(current.key)} client ${fingerprint(clientKey)} client-from ${clientKeyFrom} previous ${previousPart} revision ${revision ?? "unknown"}${entraPart}`;
}


// What the gateway logs about Ouro sign-in at start: account ids and the tenant id only, never a login or secret.
// Nothing without the Ouro tenant.
export function identityStartupLines({ identity }) {
  if (!identity) return [];
  const mapped = [...identity.legacy.byUserId.values()].map(({ accountId }) => accountId);
  const lines = [
    `Ouro sign-in: tenant ${identity.tenantId} (${identity.subdomain}); GitHub fallback ${identity.githubSignIn ? "on" : "off"}; legacy cutoff ${identity.legacy.cutoff ? identity.legacy.cutoff.toISOString() : "none"}; mapped accounts ${mapped.length ? mapped.join(", ") : "none"}`,
  ];
  if (identity.allowedLoginsIgnored) {
    lines.push("DESK_ALLOWED_LOGINS is ignored with Ouro accounts; the legacy mapping and the GitHub fallback admit only DESK_GITHUB_ACCOUNTS");
  }
  return lines;
}

export function readConfig(env) {
  const { signingKeys, clientKey, clientKeyFrom } = readKeys(env);
  const publicUrl = (env.DESK_PUBLIC_URL || "https://desk.ouro.bot").replace(/\/+$/, "");
  const hasAppKey = isSet(env.DESK_APP_KEY_FILE) || isSet(env.DESK_APP_KEY_PEM);
  const appReady = isSet(env.DESK_APP_ID) && hasAppKey && isSet(env.DESK_APP_CLIENT_ID) && isSet(env.DESK_APP_CLIENT_SECRET);
  const config = {
    port: Number(env.PORT || 8080),
    issuer: publicUrl,
    resource: `${publicUrl}/mcp`,
    githubCallbackUrl: `${publicUrl}/oauth/github/callback`,
    signingKeys,
    clientKey,
    clientKeyFrom,
    revision: isSet(env.CONTAINER_APP_REVISION) && /^\S+$/.test(env.CONTAINER_APP_REVISION) ? env.CONTAINER_APP_REVISION : undefined,
    appReady,
    appId: env.DESK_APP_ID,
    appKeyFile: env.DESK_APP_KEY_FILE,
    appKeyPem: isSet(env.DESK_APP_KEY_PEM) ? env.DESK_APP_KEY_PEM.replace(/\\n/g, "\n") : undefined,
    appClientId: env.DESK_APP_CLIENT_ID,
    appClientSecret: env.DESK_APP_CLIENT_SECRET,
    repo: env.DESK_REPO || "arimendelow/desk",
    allowedLogins: (env.DESK_ALLOWED_LOGINS || "arimendelow")
      .split(",")
      .map((login) => login.trim())
      .filter(Boolean),
    // Built here so a malformed DESK_REDIRECTS stops the gateway at start.
    redirects: createRedirectPolicy(isSet(env.DESK_REDIRECTS) ? env.DESK_REDIRECTS : undefined),
    cloneDir: env.DESK_CLONE_DIR,
    pluginDir: env.DESK_PLUGIN_DIR,
    multiTenant: env.DESK_MULTI_TENANT === "1" || env.DESK_MULTI_TENANT === "true",
    shadowDeskDir: isSet(env.DESK_SHADOW_DESK_DIR) ? env.DESK_SHADOW_DESK_DIR.trim() : undefined,
    crew: env.DESK_CREW === "on",
    identity: readIdentity(env, publicUrl),
  };
  if (appReady) {
    for (const name of ["DESK_CLONE_DIR", "DESK_PLUGIN_DIR"]) if (!isSet(env[name])) throw new Error(`${name} must be set.`);
  }
  return config;
}

const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

// What the gateway logs about its redirect allowlist at start. A
// DESK_REDIRECTS without claude.ai's callback starts cleanly but shuts out
// every claude.ai connector, so it gets a warning of its own.
export function redirectStartupLines(redirects) {
  const lines = [`redirect allowlist: ${redirects.listed.join(", ")} (plus loopback and ChatGPT connector callbacks)`];
  if (!redirects.listed.includes(CLAUDE_CALLBACK)) {
    lines.push(`WARNING: DESK_REDIRECTS leaves out ${CLAUDE_CALLBACK}, so claude.ai connectors cannot sign in or refresh`);
  }
  return lines;
}

// A GitHub user's Git author: their name (or login) and their noreply address.
export function authorOf(user) {
  const name = user.name || user.login;
  const email = user.userId ? `${user.userId}+${user.login}@users.noreply.github.com` : `${user.login}@users.noreply.github.com`;
  return { name, email };
}

// With Ouro accounts, a Desk child's Git author comes from the account's binding (Ari's is seeded with his GitHub
// noreply author), never from token claims. An account whose binding doesn't name this gateway's desk gets no child.
export function createAuthorLookup({ store, repo }) {
  return async (accountId) => {
    const binding = await store.getBinding(accountId);
    if (binding?.kind !== "github" || binding.repo !== repo || !binding.author) throw new Error(`account ${accountId} has no desk on this gateway`);
    return binding.author;
  };
}

// Reads each account the legacy mapping and the GitHub fallback name, once, and logs any that is missing: a typo or
// another tenant's id would otherwise refuse Ari's old connector at deploy. /healthz/deep fails on the same condition.
export async function checkLegacyAccounts({ store, accountIds, log: write = log }) {
  if (accountIds.length === 0) write("LEGACY ACCOUNT MAPPING EMPTY: DESK_GITHUB_ACCOUNTS names no account, so legacy tokens and the GitHub fallback admit nobody");
  for (const accountId of accountIds) {
    try {
      if ((await store.getAccount(accountId)) === null) write(`LEGACY ACCOUNT MISSING ${accountId}`);
    } catch (error) {
      write(`could not check legacy account ${accountId} (${typeof error?.name === "string" && /^\w{1,64}$/.test(error.name) ? error.name : "error"})`);
    }
  }
}

// How long the start waits for the tenant's discovery document: the same 10 s as one discovery fetch may take.
export const START_DISCOVERY_BOUND_MS = DISCOVERY_TIMEOUT_MS;

// Fetches the Ouro tenant's discovery document before the gateway listens, waiting at most `boundMs`: a document
// naming another issuer stops the start (the returned promise rejects), and one that can't be fetched in time leaves
// the document loading in the background while the legacy and GitHub paths serve. A mismatch found after the bound
// is logged (and fails /healthz/deep), never an unhandled rejection.
export async function startDiscovery(discovery, { boundMs = START_DISCOVERY_BOUND_MS, log: write = log } = {}) {
  const started = discovery.start();
  started.catch((error) => write(error?.message ?? "Entra discovery failed"));
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve("bound"), boundMs);
  });
  try {
    if ((await Promise.race([started.then(() => "started"), bound])) === "bound") {
      write(`Entra discovery is still loading after ${boundMs / 1000} s; starting without it, and Ouro sign-in waits for it`);
    }
  } finally {
    clearTimeout(timer);
  }
}

// Every 60 s, re-reads each account with a running Desk and ends that Desk, idle or not,
// when its Desk access is off or it is gone (spec item 11). A read that fails is retried once after `retryMs`; the
// Desk ends only if the cache then can't vouch for the account either (its row is older than 60 s).
export function startAccountSweep({ relay, accounts, intervalMs = 60_000, retryMs = 2_000, log: write = log }) {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function read(accountId) {
    try {
      return { row: await accounts.account(accountId, { fresh: true }) };
    } catch {
      await pause(retryMs);
      try {
        return { row: await accounts.account(accountId, { fresh: true }) };
      } catch {
        return { unconfirmed: true };
      }
    }
  }
  async function sweepOnce() {
    for (const accountId of relay.openAccounts()) {
      const { row, unconfirmed } = await read(accountId);
      if (unconfirmed) write(`sweep: account ${accountId} can't be confirmed; ended ${relay.closeAccount(accountId)} Desk(s)`);
      else if (!row?.deskAccess) write(`sweep: account ${accountId} has Desk access off; ended ${relay.closeAccount(accountId)} Desk(s)`);
    }
  }
  let running = null;
  const timer = setInterval(() => {
    running ??= sweepOnce()
      .catch((error) => write(`sweep failed (${error?.name ?? "error"})`))
      .finally(() => {
        running = null;
      });
  }, intervalMs);
  timer.unref?.();
  return { sweepOnce, stop: () => clearInterval(timer) };
}

// The Ouro tenant's parts, built from config.identity: the accounts store and its cache, discovery (fetched, within
// its bound, before the gateway listens), the tenant's sign-in, invites and the deep health check. `deps.store` and
// `deps.fetch` stand in for the Table store and the network in tests.
export async function startIdentity(config, deps = {}) {
  const { identity } = config;
  const fetch = deps.fetch ?? globalThis.fetch;
  const store =
    deps.store ??
    (identity.d1
      ? createD1Store({ client: httpD1Client({ ...identity.d1, fetch }) })
      : // Loaded only when used: Azure's libraries are half of what the gateway loads, and a person is waiting for it to start.
        (await import("./accounts/store.js")).createTableStore({ endpoint: identity.accountsEndpoint, clientId: identity.azureClientId }));
  const accounts = createAccountCache({ store });
  const discovery = createDiscovery({ subdomain: identity.subdomain, tenantId: identity.tenantId, fetch });
  await startDiscovery(discovery, deps.discoveryBoundMs ? { boundMs: deps.discoveryBoundMs } : {});
  const entra = createEntraSignIn({
    keys: config.signingKeys,
    discovery,
    tenantId: identity.tenantId,
    clientId: identity.clientId,
    clientSecret: identity.clientSecret,
    callbackUrl: identity.callbackUrl,
    store,
    repo: config.repo,
    fetch,
  });
  const invites = createInvites({ keys: config.signingKeys, store, issuer: config.issuer });
  const accountIds = [...identity.legacy.byUserId.values()].map(({ accountId }) => accountId);
  const deepHealth = createDeepHealth({ discovery, store, accountIds });
  return { store, accounts, discovery, entra, invites, deepHealth, accountIds };
}

// The provider and the Express app. `parts` is startIdentity's, or absent on a gateway without the Ouro tenant, which
// then serves exactly what it always has.
export function buildGateway({ config, relay, parts, log: write }) {
  const provider = createProvider({
    signingKeys: config.signingKeys,
    clientKey: config.clientKey,
    issuer: config.issuer,
    github: { clientId: config.appClientId ?? "unset", clientSecret: config.appClientSecret ?? "unset", signIn: config.identity?.githubSignIn === true },
    allowedLogins: config.allowedLogins,
    resource: config.resource,
    redirects: config.redirects,
    ...(write ? { log: write } : {}),
    ...(parts ? { accounts: parts.accounts, store: parts.store, repo: config.repo, entra: parts.entra, legacy: config.identity.legacy } : {}),
  });
  const app = createApp({
    provider,
    relay,
    githubCallback: provider.githubCallback,
    issuer: config.issuer,
    resource: config.resource,
    unavailable: config.appReady ? undefined : NOT_SET_UP,
    entra: parts?.entra,
    invites: parts?.invites,
    deepHealth: parts?.deepHealth,
  });
  return { provider, app };
}

// Desk's own front door, told what a Desk child would tell it. A child starts only once the desk is cloned; this answers before that, without the
// desk's own AGENTS.md until the clone is there. The first desk_status carries it either way.
export async function deskFrontDoor({ pluginDir, cloneDir, issuer, crew }) {
  const load = (file) => import(pathToFileURL(join(pluginDir, "mcp", "src", file)));
  const [{ startFrontDoor }, { hostedInstructions }, { deskVersion }] = await Promise.all(["runtime/front-door.js", "runtime/hosted.js", "package-metadata.js"].map(load));
  return ({ auth, ...streams }) =>
    startFrontDoor({
      ...streams,
      serverVersion: deskVersion({ DESK_PLUGIN_ROOT: pluginDir }) ?? undefined,
      serverIcons: [{ src: iconUrl(issuer) }],
      instructions: hostedInstructions({ root: cloneDir, pluginRoot: pluginDir, person: crew ? auth.extra.login : undefined }),
    });
}

const iconUrl = (issuer) => new URL("/assets/desk-logo.png", issuer).href;

export const deskChildArgs = (config) => [join(config.pluginDir, "mcp", "index.js"), "--root", config.cloneDir];

const passedThrough = (baseEnv) => Object.fromEntries(PASSED_THROUGH.filter((name) => baseEnv[name] !== undefined).map((name) => [name, baseEnv[name]]));

// A Desk child's whole environment. Its detached push worker inherits it, so
// it carries the token socket; it never carries a token, the App's key or its
// secrets. Git gets tokens through the credential helper and gh through the
// shim first on PATH, each fresh from the socket.
//
// `author` is the Git author: with Ouro accounts, the account's binding's
// (createAuthorLookup); without, the GitHub user of the token (`user`).
//
// `person` is the member of a Crew this session writes as; Desk finds nobody by itself here, because no one is signed in to gh.
export function deskChildEnv({ config, user, author = authorOf(user), person, socketPath, baseEnv }) {
  const { name, email } = author;
  return {
    ...passedThrough(baseEnv),
    PATH: [SHIM_DIR, baseEnv.PATH].filter(Boolean).join(delimiter),
    GIT_TERMINAL_PROMPT: "0",
    DESK_HOSTED: "1",
    DESK: config.cloneDir,
    ...(person ? { DESK_PERSON: person } : {}),
    GIT_AUTHOR_NAME: name,
    GIT_COMMITTER_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_EMAIL: email,
    DESK_TOKEN_SOCKET: socketPath,
  };
}

// Desk's own push: the script Desk's detached push worker runs, with no
// debounce. It pushes; when origin has moved on, it
// replays Desk's commits onto origin in a private worktree and pushes those.
export const deskPushArgs = (config) => [join(config.pluginDir, "mcp", "scripts", "sync-push.js"), "--root", config.cloneDir, "--debounce-ms", "0"];

// The commits in `dir` that origin does not have yet, newest first.
async function unpushed(dir, git) {
  try {
    return (await git(["-C", dir, "rev-list", "@{u}..HEAD"])).split("\n").filter(Boolean);
  } catch (error) {
    log(`could not count unpushed desk commits: ${error.message}`);
    return [];
  }
}

// Runs Desk's own push on the clone until origin has every commit or
// `timeoutMs` runs out. A push can end with commits still local, so it runs
// again while any remain, `retryMs` apart. A push still running at the deadline is killed. Commits still unpushed then, such as ones that
// conflict with origin, go to a branch of their own on origin, because the next start clones origin afresh.
export async function pushDesk({ dir, args, env, git, timeoutMs = 60_000, retryMs = 2_000 }) {
  const deadline = Date.now() + timeoutMs;
  let ahead = await unpushed(dir, git);
  // Desk commits log entries in batches, so a write may still be uncommitted; its push commits it.
  let dirty = (await git(["-C", dir, "status", "--porcelain"])).trim() !== "";
  while ((ahead.length > 0 || dirty) && Date.now() < deadline) {
    dirty = false;
    const push = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "inherit"], env });
    const exited = new Promise((resolve) => {
      push.once("close", resolve);
      push.once("error", (error) => {
        log(`could not run Desk's push: ${error.message}`);
        resolve();
      });
    });
    const timer = setTimeout(() => {
      log(`Desk's push did not finish within ${timeoutMs / 1000} s; stopping it`);
      push.kill("SIGKILL");
    }, Math.max(deadline - Date.now(), 0));
    await exited;
    clearTimeout(timer);
    ahead = await unpushed(dir, git);
    if (ahead.length > 0 && Date.now() + retryMs < deadline) await new Promise((resolve) => setTimeout(resolve, retryMs));
    else break;
  }
  if (ahead.length === 0) return ahead;
  const branch = `hosted-unpushed-${ahead[0].slice(0, 12)}`;
  try {
    await git(["-C", dir, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], { timeoutMs: 30_000 });
    log(`DESK WRITES ON A BRANCH: ${ahead.length} commit(s) could not join main and wait on ${branch}`);
  } catch (error) {
    log(`DESK WRITES NOT PUSHED: ${ahead.length} commit(s) in ${dir} are not on origin and will be lost: ${ahead.join(" ")} (${error.message})`);
  }
  return ahead;
}

// Stops the gateway without losing desk writes: no new connections or
// sessions, every Desk child stopped, then Desk's own push of whatever the
// clone still holds, and only then the token socket that push authenticates
// through.
export async function stopGateway({ server, relay, pushDesk: push, closeTokenSocket }) {
  server.close();
  await relay?.close();
  await push?.();
  await closeTokenSocket?.();
  server.closeAllConnections();
}

export async function main(env = process.env, deps = {}) {
  const config = readConfig(env);
  if (env.DESK_VERSION) log(`version ${env.DESK_VERSION}`);
  log(keysStartupLine(config));
  for (const line of identityStartupLines(config)) log(line);
  let relay = null;
  let push;
  let closeTokenSocket;
  // The Ouro tenant comes first, so a tenant naming another issuer stops the start before the clone.
  const parts = config.identity ? await startIdentity(config, deps) : null;
  if (parts) checkLegacyAccounts({ store: parts.store, accountIds: parts.accountIds });
  const authorFor = parts ? createAuthorLookup({ store: parts.store, repo: config.repo }) : null;

  if (config.appReady) {
    const runtimeDir = mkdtempSync(join(tmpdir(), "desk-hosted-")); // mode 0700
    const socketPath = join(runtimeDir, "git-token.sock");
    const privateKeyPem = config.appKeyPem ?? readFileSync(config.appKeyFile, "utf8");
    const mint = () => installationToken({ appId: config.appId, privateKeyPem, repo: config.repo });
    const tokenServer = serveTokens({ socketPath, mint });
    await once(tokenServer, "listening");
    closeTokenSocket = () => {
      tokenServer.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    };

    const gitEnv = { ...passedThrough(env), GIT_TERMINAL_PROMPT: "0", DESK_TOKEN_SOCKET: socketPath };
    const git = (args, options) => runGit(args, { ...options, env: gitEnv });
    // The clone runs beside the gateway, which answers and signs people in without it; only a tool call waits. A failed clone is tried again
    // by the Desk that waited on it, or by the next one.
    let clone;
    let cloned = false;
    const openDesk = () =>
      (clone ??= ensureClone({ dir: config.cloneDir, repo: config.repo, git }).then(
        () => {
          cloned = true;
          log(`desk clone ready at ${config.cloneDir}`);
        },
        (error) => {
          clone = undefined;
          log(`clone-failed: ${error.message}`);
          throw error;
        },
      ));
    openDesk().catch(() => {});

    // The shutdown push commits a rebase under the last signed-in user's
    // author. If nobody has signed in since this start, that is the first
    // allowed login's or, with Ouro accounts, the first mapped account's
    // binding's (or a neutral one when it can't be read).
    const authorOfLogin = (user) => (config.crew ? memberAuthor(user.login, config.issuer) : authorOf(user));
    let lastAuthor = parts ? null : authorOfLogin({ login: config.crew ? "crew" : config.allowedLogins[0] });
    relay = createRelay({
      frontDoor: await deskFrontDoor(config),
      ready: () => openDesk().catch(openDesk),
      spawnDesk: async ({ auth }) => {
        const author = authorFor ? await authorFor(auth.extra.accountId) : authorOfLogin(auth.extra);
        lastAuthor = author;
        return spawn(process.execPath, deskChildArgs(config), {
          stdio: "pipe",
          env: deskChildEnv({ config, author, person: config.crew ? auth.extra.login : undefined, socketPath, baseEnv: env }),
        });
      },
    });
    const shutdownAuthor = async () =>
      lastAuthor ??
      (parts.accountIds.length ? await authorFor(parts.accountIds[0]).catch(() => null) : null) ?? { name: "Hosted Desk", email: "hosted-desk@users.noreply.desk.ouro.bot" };
    push = async () =>
      cloned && pushDesk({ dir: config.cloneDir, args: deskPushArgs(config), env: deskChildEnv({ config, author: await shutdownAuthor(), socketPath, baseEnv: env }), git });
  } else {
    log(NOT_SET_UP);
  }

  if (config.crew && !relay) throw new Error(NOT_SET_UP);
  const { app } = config.crew ? { app: createLinksApp({ relay }) } : buildGateway({ config, relay, parts });
  const server = app.listen(config.port);
  await once(server, "listening");
  log(`listening on ${config.port} for ${config.resource}; GitHub callback ${config.githubCallbackUrl}`);
  for (const line of redirectStartupLines(config.redirects)) log(line);
  const sweep = parts && relay ? startAccountSweep({ relay, accounts: parts.accounts }) : null;

  let stopping = null;
  const shutdown = () => {
    sweep?.stop();
    parts?.discovery.stop();
    stopping ??= stopGateway({ server, relay, pushDesk: push, closeTokenSocket }).then(
      () => process.exit(0),
      (error) => {
        const code = "shutdown-failed";
        log(`${code}: ${error.message}`);
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const code = "start-failed";
    log(`${code}: ${error.message}`);
    process.exit(1);
  });
}
