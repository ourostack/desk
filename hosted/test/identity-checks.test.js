// identity-checks.mjs and .github/workflows/identity-checks.yml against a recording fake az. Nothing here reaches
// Azure, Graph or GitHub. These cover Review Focus 8 (no key material in output or argv) and 11 (the renewal never
// sends a key tagged revoked).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alertText, ALERT_PHRASES, main, parseFlags, phrase as phraseOf, runChecks } from "../infra/identity-checks.mjs";
import { fingerprint } from "../src/auth/seal.js";

const NOW = Date.parse("2026-10-10T06:00:00Z");
const DAY = 24 * 3600 * 1000;
const TENANT = "c12edfb6-c5ab-4bf8-b1d5-1f053311d396";
const PROD_TENANT = "de8841c3-7799-4523-bbad-44f8a2426eaa";
const OTHER_TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const GATEWAY_OBJECT = "0b0b0b0b-0000-4000-8000-00000000000b";
const GATEWAY_APP_ID = "0c0c0c0c-0000-4000-8000-00000000000c";
const ACCOUNT = "acct_7Qx2Lm9PzW4n";
const KEY_A = "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgAPPLEKEYSLOTAAAAAAAA\n-----END PRIVATE KEY-----\n";
const KEY_B = "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgAPPLEKEYSLOTBBBBBBBB\n-----END PRIVATE KEY-----\n";
const SECRET_HINT = "Gw~";
// What Graph's certificateData takes: the .p8's Base64 body, without the PEM lines or line breaks (spike, 2026-10-11).
const BODY_A = KEY_A.split("\n")[1];
const BODY_B = KEY_B.split("\n")[1];
// An external tenant gives the Apple provider a GUID id (the test tenant's, from the spike), not B2C's fixed name.
const APPLE_PROVIDER_ID = "18fc0b27-71d7-4192-9fd0-03735a28864e";
const BASE64_ONLY = /^[A-Za-z0-9+/]+={0,2}$/;
// The operator's admin app and its keychain secret (spike Step 3), for local runs with --admin-app.
const ADMIN_APP_ID = "8d518663-4a25-4c58-ba35-3ec34fa99072";
const ADMIN_SECRET = "Kc8~adminKeychainSecret.value_2";
const GRAPH = "https://graph.microsoft.com/v1.0/";
const iso = (ms) => new Date(ms).toISOString();

class CallFailed extends Error {
  constructor(message, stderr) {
    super(message);
    this.stderr = stderr;
  }
}

function record(env, { outcome = "A", gatewayApp = { appId: GATEWAY_APP_ID, objectId: GATEWAY_OBJECT } } = {}) {
  return {
    env,
    tenant: { name: env === "prod" ? "ourobot" : "ourobottest", subdomain: env === "prod" ? "ourobot" : "ourobottest", id: env === "prod" ? PROD_TENANT : TENANT },
    gatewayApp,
    adminApp: { appId: ADMIN_APP_ID },
    apple: { outcome, developerId: "TEAMID1234", serviceId: "bot.ouro.identity.test", keyIds: { a: "KEYIDAAAAA", b: "KEYIDBBBBB" }, providerId: APPLE_PROVIDER_ID },
    ari: { accountId: ACCOUNT, githubUserId: 16390116, githubLogin: "arimendelow" },
  };
}

// A cloud where every check passes: a gateway secret ending in 11 months, Apple renewed 10 days ago on slot a.
function healthyCloud(env = "test") {
  return {
    tenantId: env === "prod" ? PROD_TENANT : TENANT,
    passwordCredentials: [
      { keyId: "k-old", endDateTime: iso(NOW + 5 * DAY), hint: SECRET_HINT, displayName: "desk-gateway-old" },
      { keyId: "k-new", endDateTime: iso(NOW + 330 * DAY), hint: SECRET_HINT, displayName: "desk-gateway-new" },
    ],
    provider: { id: APPLE_PROVIDER_ID, "@odata.type": "#microsoft.graph.appleManagedIdentityProvider", keyId: "KEYIDAAAAA", certificateData: BODY_A },
    patchFailure: null,
    azure: { state: "Enabled", spendingLimit: "On", spent: 3 },
    vault: {
      // Each key carries the Key ID and fingerprint the import read from it (review C1).
      [`apple-siwa-key-a-${env}`]: { value: KEY_A, tags: { "imported-at": iso(NOW - 40 * DAY), "key-id": "KEYIDAAAAA", fingerprint: fingerprint(KEY_A) } },
      [`apple-siwa-key-b-${env}`]: { value: KEY_B, tags: { "imported-at": iso(NOW - 40 * DAY), "key-id": "KEYIDBBBBB", fingerprint: fingerprint(KEY_B) } },
      // The gateway's client secret names the Entra credential it holds (review I3).
      [`entra-client-secret-${env}`]: { value: "Gw~not-read-by-the-checks", tags: { "key-id": "k-new" } },
      [`apple-siwa-active-${env}`]: { value: "a", tags: { "apple-renewed-at": iso(NOW - 10 * DAY) } },
    },
  };
}

function fakeAz(cloud) {
  const calls = [];
  const opt = (args, flag) => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
  };
  const json = (value) => ({ stdout: `${JSON.stringify(value)}\n` });
  const tsv = (value) => ({ stdout: `${value}\n` });
  const notFound = (what) => {
    throw new CallFailed(`not found: ${what}`, `ERROR: (SecretNotFound) A secret with (name/id) ${what} was not found in this key vault. HTTP 404`);
  };
  function graph(method, url, body) {
    const path = url.slice(GRAPH.length).split("?")[0];
    if (path === `applications/${GATEWAY_OBJECT}` && method === "get") return { id: GATEWAY_OBJECT, appId: GATEWAY_APP_ID, passwordCredentials: cloud.passwordCredentials };
    if (path === `identity/identityProviders/${cloud.provider?.id}`) {
      if (method === "get") {
        const { certificateData, ...shown } = cloud.provider;
        void certificateData;
        return shown;
      }
      if (method === "patch") {
        if (cloud.patchFailure) throw new CallFailed("az rest failed", cloud.patchFailure);
        // As Graph answers a whole PEM, or anything else that isn't plain Base64.
        if (body.certificateData !== undefined && !BASE64_ONLY.test(body.certificateData)) {
          throw new CallFailed("az rest failed", `ERROR: Bad Request({"error":{"code":"Request_BadRequest","message":"The property 'CertificateData' should be a Base64 encoded string."}})`);
        }
        cloud.patches.push(body);
        // Graph answered 204 but kept the old key (the read-back must catch it).
        if (cloud.patchIgnored) return null;
        Object.assign(cloud.provider, body);
        return null;
      }
    }
    if (path === "identity/identityProviders" && method === "get") return { value: cloud.provider ? [(({ certificateData, ...rest }) => rest)(cloud.provider)] : [] };
    throw new CallFailed(`fake Graph has no ${method} ${path}`, "");
  }
  async function runner(cmd, args, { input } = {}) {
    calls.push({ cmd, args: [...args], input });
    if (cmd === "security" && args[0] === "find-generic-password") {
      const item = cloud.keychain?.[opt(args, "-s")];
      if (!item || item.account !== opt(args, "-a")) throw new CallFailed("security failed: exit 44", "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.");
      return tsv(item.password);
    }
    if (cmd !== "az") throw new CallFailed(`fake has no ${cmd}`, "");
    // Local runs: az's own token is delegated and can't reach the Apple provider (spike Step 3).
    if (cloud.delegatedAz && args[0] === "rest" && opt(args, "--url").includes("identity/identityProviders")) {
      throw new CallFailed("az rest failed: Forbidden", `ERROR: Forbidden({"error":{"code":"Authorization_RequestDenied","message":"Insufficient privileges to complete the operation."}})`);
    }
    const joined = args.join(" ");
    if (joined.startsWith("account show")) return tsv(cloud.tenantId);
    if (args[0] === "rest" && opt(args, "--url").startsWith("https://management.azure.com/")) {
      const { state, spendingLimit, spent } = cloud.azure;
      if (!opt(args, "--url").includes("/budgets/")) return json({ state, subscriptionPolicies: { spendingLimit } });
      return json({ properties: { amount: 150, ...(spent === undefined ? {} : { currentSpend: { amount: spent, unit: "USD" } }) } });
    }
    if (args[0] === "rest") {
      const result = graph(opt(args, "--method"), opt(args, "--url"), input ? JSON.parse(input) : undefined);
      return result === null ? { stdout: "" } : json(result);
    }
    if (joined.startsWith("keyvault secret show")) {
      const secret = cloud.vault[opt(args, "--name")] ?? notFound(opt(args, "--name"));
      if (opt(args, "--query") === "tags") return json(secret.tags);
      return tsv(secret.value);
    }
    if (joined.startsWith("keyvault secret set")) {
      const tags = {};
      const index = args.indexOf("--tags");
      if (index !== -1) for (let i = index + 1; i < args.length && !args[i].startsWith("--"); i += 1) tags[args[i].split("=")[0]] = args[i].slice(args[i].indexOf("=") + 1);
      cloud.vault[opt(args, "--name")] = { value: input, tags };
      cloud.sets.push({ name: opt(args, "--name"), at: calls.length });
      return tsv("https://kv/secrets/x/v2");
    }
    throw new CallFailed(`fake az has no ${joined}`, "");
  }
  // The admin app's token and its app-only Graph calls, recorded as cmd "fetch".
  async function fetch(url, { method = "GET", headers = {}, body } = {}) {
    calls.push({ cmd: "fetch", args: [method, url], input: body });
    const reply = (status, value) => new Response(value === null ? null : JSON.stringify(value), { status });
    if (url.startsWith("https://login.microsoftonline.com/")) {
      const form = new URLSearchParams(body);
      if (form.get("client_id") !== ADMIN_APP_ID || form.get("client_secret") !== ADMIN_SECRET) return reply(401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." });
      const claims = { tid: cloud.adminTokenTenant ?? url.split("/")[3], appid: ADMIN_APP_ID, roles: ["IdentityProvider.ReadWrite.All", "IdentityUserFlow.ReadWrite.All", "EventListener.ReadWrite.All", "Policy.ReadWrite.AuthenticationMethod", "Application.ReadWrite.All"] };
      return reply(200, { access_token: ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "c2ln"].join(".") });
    }
    if (!/^Bearer e30\./.test(headers.Authorization ?? "")) return reply(401, { error: { code: "InvalidAuthenticationToken", message: "no token" } });
    try {
      const answer = graph(method.toLowerCase(), url, body === undefined ? undefined : JSON.parse(body));
      return reply(answer === null ? 204 : 200, answer);
    } catch (error) {
      const status = Number(/\((\d{3})\)|Bad Request/.test(error.stderr ?? "") ? 400 : 404);
      return reply(status, { error: { code: "Request_BadRequest", message: "refused" } });
    }
  }
  cloud.patches ??= [];
  cloud.sets ??= [];
  return { runner, fetch, calls };
}

function setup(t, { env = "test", rec = record(env), cloud = healthyCloud(env) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-identity-checks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, `identity-${env}.json`), JSON.stringify(rec));
  const fake = fakeAz(cloud);
  const logs = [];
  const go = (options = {}) => runChecks({ env, runner: fake.runner, fetch: fake.fetch, now: () => NOW, recordDir: dir, log: (line) => logs.push(line), ...options });
  // The command line, with its streams captured.
  const cli = async (argv) => {
    const out = [];
    const err = [];
    const code = await main(argv, { runner: fake.runner, fetch: fake.fetch, now: () => NOW, recordDir: dir, stdout: (text) => out.push(text), stderr: (text) => err.push(text) });
    return { code, stdout: out.join(""), stderr: err.join("") };
  };
  return { dir, cloud, fake, logs, go, cli };
}

const failed = (result) => result.results.filter(({ ok }) => !ok).map(({ check }) => check);
const patchCalls = (fake) => fake.calls.filter(({ args }) => args[0] === "rest" && args.includes("patch"));
const markerTag = (cloud, env = "test") => cloud.vault[`apple-siwa-active-${env}`]?.tags["apple-renewed-at"];

// --- The plan's tests -------------------------------------------------------------------------------------------

test("refuses when the Graph tenant isn't the file's tenant", async (t) => {
  const { go, fake, cloud, cli } = setup(t);
  cloud.tenantId = OTHER_TENANT;
  const result = await go({ renewApple: true });
  assert.equal(result.ok, false);
  assert.deepEqual(failed(result), ["graph-tenant"]);
  // Nothing past the tenant check runs: no Graph read, no Key Vault, no app read, no PATCH.
  assert.deepEqual(fake.calls.map(({ args }) => args.slice(0, 2).join(" ")), ["account show"]);
  const { code, stderr } = await cli(["--env", "test"]);
  assert.notEqual(code, 0);
  assert.match(stderr, /^identity-checks: graph-tenant: az's current account is not in this env's Ouro tenant/m);
  assert.equal(stderr.trim().split("\n").length, 1, "one line");
});

test("renewal writes apple-renewed-at only after a 2xx PATCH and alternates key slots", async (t) => {
  const { go, fake, cloud } = setup(t);
  const result = await go({ renewApple: true });
  assert.equal(result.ok, true, JSON.stringify(result.results));
  assert.equal(cloud.patches.length, 1);
  assert.deepEqual(cloud.patches[0], { "@odata.type": "#microsoft.graph.appleManagedIdentityProvider", keyId: "KEYIDBBBBB", certificateData: BODY_B });
  // The tag is written after the PATCH, never before.
  const patchIndex = fake.calls.findIndex(({ args }) => args[0] === "rest" && args.includes("patch"));
  const setIndex = fake.calls.findIndex(({ args }) => args.slice(0, 3).join(" ") === "keyvault secret set");
  assert.ok(patchIndex !== -1 && setIndex > patchIndex);
  assert.equal(markerTag(cloud), iso(NOW));
  assert.equal(cloud.vault["apple-siwa-active-test"].value, "b");
  // The key went through stdin only, and the PATCH body is the only input that held it.
  assert.ok(!fake.calls.some(({ args }) => args.some((arg) => arg.includes("PRIVATE KEY"))));
  // Next month the other slot goes back.
  const second = await go({ renewApple: true, now: () => NOW + 31 * DAY });
  assert.equal(second.ok, true);
  assert.equal(cloud.patches[1].keyId, "KEYIDAAAAA");
  assert.equal(cloud.patches[1].certificateData, BODY_A);
  assert.equal(cloud.vault["apple-siwa-active-test"].value, "a");
});

test("renewal never sends a slot tagged revoked, re-sends the live slot and exits non-zero", async (t) => {
  const { go, cloud, fake, cli } = setup(t);
  cloud.vault["apple-siwa-key-b-test"].tags.revoked = "2026-10-01";
  const before = markerTag(cloud);
  const result = await go({ renewApple: true });
  assert.equal(result.ok, false);
  assert.deepEqual(failed(result), ["apple-renewal"]);
  assert.equal(cloud.patches.length, 1);
  assert.equal(cloud.patches[0].keyId, "KEYIDAAAAA");
  assert.equal(cloud.patches[0].certificateData, BODY_A);
  // The revoked key is never even read, and a re-send can't prove a new client secret, so the age keeps counting.
  assert.ok(!fake.calls.some(({ args }) => args.includes("apple-siwa-key-b-test") && args.includes("value")));
  assert.equal(markerTag(cloud), before);
  const { code, stderr } = await cli(["--env", "test", "--renew-apple"]);
  assert.notEqual(code, 0);
  assert.match(stderr, /apple-renewal: the next key slot is revoked or missing/);
});

test("a slot that was never imported counts as unusable, and with both slots unusable nothing is sent", async (t) => {
  const { go, cloud } = setup(t);
  delete cloud.vault["apple-siwa-key-b-test"];
  const resent = await go({ renewApple: true });
  assert.deepEqual(failed(resent), ["apple-renewal"]);
  assert.equal(cloud.patches.at(-1).keyId, "KEYIDAAAAA");
  cloud.vault["apple-siwa-key-a-test"].tags.revoked = "2026-10-02";
  const count = cloud.patches.length;
  const none = await go({ renewApple: true });
  assert.deepEqual(failed(none), ["apple-renewal"]);
  assert.equal(cloud.patches.length, count, "no PATCH when neither slot is usable");
  assert.ok(none.results.find(({ check }) => check === "apple-renewal").code === "no-usable-slot");
});

test("a live slot tagged revoked is replaced by the other slot as a normal renewal", async (t) => {
  const { go, cloud } = setup(t);
  cloud.vault["apple-siwa-key-a-test"].tags.revoked = "2026-10-02";
  const result = await go({ renewApple: true });
  assert.equal(result.ok, true);
  assert.equal(cloud.patches[0].keyId, "KEYIDBBBBB");
  assert.equal(markerTag(cloud), iso(NOW));
});

test("a 4xx PATCH leaves the tag unchanged and exits non-zero", async (t) => {
  const { go, cloud, cli } = setup(t);
  cloud.patchFailure = `ERROR: Bad Request({"error":{"code":"Request_BadRequest","message":"Invalid key"}})`;
  const before = structuredClone(cloud.vault["apple-siwa-active-test"]);
  const result = await go({ renewApple: true });
  assert.equal(result.ok, false);
  assert.deepEqual(failed(result), ["apple-renewal"]);
  assert.deepEqual(cloud.vault["apple-siwa-active-test"], before);
  assert.deepEqual(cloud.sets, []);
  const { code, stderr } = await cli(["--env", "test", "--renew-apple"]);
  assert.notEqual(code, 0);
  assert.match(stderr, /apple-renewal: Graph refused the update; the renewal date is unchanged/);
});

// A refused PATCH's log line may carry fixed-vocabulary hints (a code, property mentions, a message hint) and nothing else
// from Graph's answer. They are clues, not a cause.
async function refusal(t, patchFailure, options = {}) {
  const { go, cloud, logs } = setup(t, options.setup);
  cloud.patchFailure = patchFailure;
  const before = structuredClone(cloud.vault["apple-siwa-active-test"]);
  const run = await go({ renewApple: true, ...options.go });
  assert.deepEqual(failed(run), ["apple-renewal"]);
  assert.equal(run.results.find(({ check }) => check === "apple-renewal").code, "refused");
  assert.deepEqual(cloud.vault["apple-siwa-active-test"], before);
  assert.deepEqual(cloud.sets, []);
  assert.equal(alertText({ env: "test", now: NOW, results: run.results }).includes("Request_"), false);
  assert.match(alertText({ env: "test", now: NOW, results: run.results }), /Graph refused the update; the renewal date is unchanged/);
  return logs.filter((line) => line.startsWith("apple-renewal: Graph did not accept"));
}

test("a refused renewal logs fixed-vocabulary hints from the Azure CLI's error, not its text", async (t) => {
  const lines = await refusal(t, `ERROR: Bad Request({"error":{"code":"Request_BadRequest","message":"The property 'keyId' is required, and CERTIFICATEDATA is missing."}})`);
  assert.deepEqual(lines, ["apple-renewal: Graph did not accept the PATCH of slot b (Bad Request; code Request_BadRequest; mentions certificateData, keyId; message hint required-property)."]);
});

test("a refused renewal through the admin app logs the same hints from its Graph error", async (t) => {
  const { cloud, fake } = setup(t, { cloud: localCloud() });
  void cloud;
  const answer = (status, error) => new Response(JSON.stringify({ error }), { status });
  const lines = await refusal(t, null, {
    setup: { cloud: localCloud() },
    go: {
      adminApp: true,
      fetch: async (url, init = {}) => (init.method === "PATCH" ? answer(400, { code: "NotSupported", message: "This operation is not supported for serviceId." }) : fake.fetch(url, init)),
    },
  });
  assert.deepEqual(lines, ["apple-renewal: Graph did not accept the PATCH of slot b (HTTP 400; code NotSupported; mentions serviceId; message hint unsupported-operation)."]);
});

test("a refused renewal never logs a code or message Graph echoes, even key material", async (t) => {
  const echoed = BODY_B;
  const lines = await refusal(t, `ERROR: Bad Request({"error":{"code":"Request_BadRequest_${echoed}","message":"certificateData ${echoed} is not valid base64 ${KEY_B.split("\n")[1].slice(-20)}"}})`);
  assert.deepEqual(lines, ["apple-renewal: Graph did not accept the PATCH of slot b (Bad Request; code other; mentions certificateData; message hint base64-format)."]);
  for (const line of lines) {
    assert.ok(!line.includes(echoed.slice(-20)), "part of the echoed key appeared");
    assert.ok(!line.includes("Request_BadRequest_"), "the dynamic code appeared");
  }
});

test("a refused renewal reads a multiline or truncated answer without throwing and keeps only the vocabulary", async (t) => {
  assert.deepEqual(await refusal(t, 'ERROR: Bad Request({\n"error":{\n"code":"BadRequest",\n"message":"developerId\nis required"}})'), [
    "apple-renewal: Graph did not accept the PATCH of slot b (Bad Request; code BadRequest; mentions developerId; message hint required-property).",
  ]);
  assert.deepEqual(await refusal(t, 'ERROR: Bad Request({"error":{"code":"InvalidRequest","message":"displayName'), [
    "apple-renewal: Graph did not accept the PATCH of slot b (Bad Request; code InvalidRequest; mentions displayName).",
  ]);
});

test("a refused renewal decodes escaped quotes in valid JSON, and an oversized code is never inspected or echoed", async (t) => {
  assert.deepEqual(await refusal(t, 'ERROR: Bad Request({"error":{"code":"Request_BadRequest","message":"The property \\"keyId\\" is required.\\nSee \\u0041."}})'), [
    "apple-renewal: Graph did not accept the PATCH of slot b (Bad Request; code Request_BadRequest; mentions keyId; message hint required-property).",
  ]);
  const long = `Request_BadRequest${"x".repeat(20000)}`;
  assert.deepEqual(await refusal(t, `ERROR: Bad Request({"error":{"code":"${long}","message":"refused"}})`), [
    "apple-renewal: Graph did not accept the PATCH of slot b (Bad Request).",
  ]);
  const { fake } = setup(t, { cloud: localCloud() });
  const lines = await refusal(t, null, {
    setup: { cloud: localCloud() },
    go: { adminApp: true, fetch: async (url, init = {}) => (init.method === "PATCH" ? new Response(JSON.stringify({ error: { code: long, message: "refused" } }), { status: 400 }) : fake.fetch(url, init)) },
  });
  assert.deepEqual(lines, ["apple-renewal: Graph did not accept the PATCH of slot b (HTTP 400; code other; message hint unclassified)."]);
  assert.ok(!lines.join("").includes("xxxx"));
});

test("a refused renewal with no safe detail keeps the plain status line", async (t) => {
  const plain = ["apple-renewal: Graph did not accept the PATCH of slot b (Bad Request)."];
  // Nothing beyond the status, and an answer too long to read past its first 16 KiB.
  assert.deepEqual(await refusal(t, "ERROR: Bad Request()"), plain);
  assert.deepEqual(await refusal(t, `ERROR: Bad Request(${"x".repeat(20000)} keyId "code":"Request_BadRequest" is required)`), plain);
  // A prose answer.
  assert.deepEqual(await refusal(t, "ERROR: Bad Request(The service is busy.)"), plain);
});

test("alerts when the Entra client secret ends within 30 days", async (t) => {
  const { go, cloud } = setup(t);
  assert.equal((await go()).ok, true, "the credential Key Vault holds counts, not an older leftover about to end");
  cloud.passwordCredentials[1].endDateTime = iso(NOW + 29 * DAY);
  const soon = await go();
  assert.deepEqual(failed(soon), ["entra-client-secret"]);
  const entry = soon.results.find(({ check }) => check === "entra-client-secret");
  assert.equal(entry.code, "ends-soon");
  assert.deepEqual(entry.dates, ["2026-11-08"]);
  cloud.passwordCredentials = [{ keyId: "k-new", endDateTime: iso(NOW - DAY), hint: SECRET_HINT }];
  assert.equal((await go()).results.find(({ check }) => check === "entra-client-secret").code, "ended");
  cloud.passwordCredentials = [];
  assert.equal((await go()).results.find(({ check }) => check === "entra-client-secret").code, "none");
});

test("the gateway app is read by object id, selecting passwordCredentials only", async (t) => {
  const { go, fake } = setup(t);
  await go();
  const read = fake.calls.find(({ args }) => args[0] === "rest" && args.some((arg) => arg.includes("applications/")));
  assert.equal(read.args[read.args.indexOf("--url") + 1], `${GRAPH}applications/${GATEWAY_OBJECT}?$select=passwordCredentials`);
});

test("alerts when the Apple secret is older than 5 months", async (t) => {
  const { go, cloud } = setup(t);
  cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = "2026-05-01T06:00:00.000Z";
  const old = await go();
  assert.deepEqual(failed(old), ["apple-secret-age"]);
  const entry = old.results.find(({ check }) => check === "apple-secret-age");
  assert.equal(entry.code, "ends-soon");
  assert.deepEqual(entry.dates, ["2026-05-01", "2026-11-01"]);
  // Four months old is fine: the six-month secret ends more than 30 days out.
  cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = "2026-06-12T06:00:00.000Z";
  assert.equal((await go()).ok, true);
  // No recorded renewal is an alert too.
  delete cloud.vault["apple-siwa-active-test"];
  assert.equal((await go()).results.find(({ check }) => check === "apple-secret-age").code, "unrecorded");
});

test("no key material appears in stdout, stderr or argv", async (t) => {
  for (const scenario of ["renew", "revoked", "refused", "all-failing"]) {
    const { cloud, fake, cli, dir } = setup(t);
    if (scenario === "revoked") cloud.vault["apple-siwa-key-b-test"].tags.revoked = "2026-10-01";
    if (scenario === "refused") cloud.patchFailure = `ERROR: Bad Request({"error":{"message":"certificateData ${KEY_B.split("\n")[1]} is invalid"}})`;
    if (scenario === "all-failing") {
      cloud.passwordCredentials = [{ keyId: "k", endDateTime: iso(NOW + DAY), hint: SECRET_HINT }];
      cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = "2026-01-01T00:00:00Z";
    }
    const alertFile = join(dir, "alert.md");
    const { stdout, stderr } = await cli(["--env", "test", "--renew-apple", "--alert-file", alertFile]);
    const argv = fake.calls.map(({ cmd, args }) => [cmd, ...args].join(" ")).join("\n");
    // Inputs other than the PATCH (the marker's slot letter) carry no key either.
    const otherInputs = fake.calls.filter(({ args }) => !(args[0] === "rest" && args.includes("patch"))).map(({ input }) => input ?? "").join("\n");
    const alert = existsSync(alertFile) ? readFileSync(alertFile, "utf8") : "";
    for (const text of [stdout, stderr, argv, otherInputs, alert]) {
      for (const key of [KEY_A, KEY_B]) {
        assert.ok(!text.includes(key.split("\n")[1]), `${scenario}: key material appeared`);
        assert.ok(!text.includes(key.split("\n")[1].slice(-20)), `${scenario}: part of a key appeared`);
      }
      assert.ok(!text.includes(ACCOUNT), `${scenario}: an accountId appeared`);
      assert.ok(!text.includes(SECRET_HINT), `${scenario}: the client secret's hint appeared`);
    }
  }
});

test("the alert text holds only check names and dates", async (t) => {
  // Every check failing in every way it can, each rendered into the alert.
  const { cloud, cli, dir } = setup(t, { env: "prod", rec: record("prod") });
  cloud.passwordCredentials = [{ keyId: "k", endDateTime: iso(NOW + 2 * DAY), hint: SECRET_HINT }];
  cloud.vault["apple-siwa-active-prod"].tags["apple-renewed-at"] = "2026-03-01T00:00:00Z";
  cloud.vault["apple-siwa-key-b-prod"].tags.revoked = "2026-10-01";
  const alertFile = join(dir, "alert.md");
  const { code } = await cli(["--env", "prod", "--renew-apple", "--alert-file", alertFile]);
  assert.notEqual(code, 0);
  const alert = readFileSync(alertFile, "utf8");
  const lines = alert.trim().split("\n");
  assert.equal(lines[0], "Identity checks for prod failed on 2026-10-10.");
  const allowed = new Set(Object.entries(ALERT_PHRASES).flatMap(([check, phrases]) => Object.values(phrases).map((phrase) => `- ${check}: ${phrase}`)));
  const body = lines.slice(1).filter(Boolean);
  assert.equal(body.length, 3, alert);
  for (const line of body) assert.ok(allowed.has(line.replace(/\d{4}-\d{2}-\d{2}/g, "{date}")), `not a known phrase: ${line}`);
  for (const id of [ACCOUNT, PROD_TENANT, GATEWAY_OBJECT, GATEWAY_APP_ID, "KEYIDAAAAA", "KEYIDBBBBB", APPLE_PROVIDER_ID, "TEAMID1234", SECRET_HINT]) assert.ok(!alert.includes(id), `alert holds ${id}`);
  // A read that fails renders as a fixed phrase, never as az's error text.
  const failing = alertText({ env: "test", now: NOW, results: [{ check: "entra-client-secret", ok: false, code: "unreadable", dates: [], detail: `tenant ${TENANT} said no for ${ACCOUNT}` }] });
  assert.ok(!failing.includes(TENANT) && !failing.includes(ACCOUNT));
});

// --- Outcomes, flags and the outcome-B record ---------------------------------------------------------------------

test("--renew-apple runs only under outcome A; with null or B the checks alert from the tag age and send nothing", async (t) => {
  for (const outcome of [null, "B"]) {
    const { go, cloud } = setup(t, { rec: record("test", { outcome }) });
    const refused = await go({ renewApple: true });
    assert.deepEqual(failed(refused), ["apple-renewal"]);
    assert.equal(refused.results.find(({ check }) => check === "apple-renewal").code, "not-outcome-a");
    assert.deepEqual(cloud.patches, []);
    // The daily run still checks the age of the last manual upload.
    cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = "2026-04-01T00:00:00Z";
    const daily = await go();
    assert.deepEqual(failed(daily), ["apple-secret-age"]);
    assert.deepEqual(cloud.patches, []);
  }
});

test("--record-apple-upload records a manual upload once Graph shows that slot's key, and refuses otherwise", async (t) => {
  const { go, cloud } = setup(t, { rec: record("test", { outcome: "B" }) });
  delete cloud.vault["apple-siwa-active-test"];
  const wrong = await go({ recordAppleUpload: "b" });
  assert.equal(wrong.ok, false);
  assert.equal(cloud.vault["apple-siwa-active-test"], undefined);
  const right = await go({ recordAppleUpload: "a" });
  assert.equal(right.ok, true, JSON.stringify(right.results));
  assert.equal(cloud.vault["apple-siwa-active-test"].value, "a");
  assert.equal(markerTag(cloud), iso(NOW));
  assert.deepEqual(cloud.patches, []);
});

test("the command line takes --env, --renew-apple, --record-apple-upload and --alert-file, one action at a time", () => {
  assert.deepEqual(parseFlags(["--env", "prod"]), { env: "prod", renewApple: false, recordAppleUpload: undefined, alertFile: undefined, adminApp: false, showAppleKey: false });
  assert.deepEqual(parseFlags(["--env", "test", "--renew-apple", "--alert-file", "/x"]), { env: "test", renewApple: true, recordAppleUpload: undefined, alertFile: "/x", adminApp: false, showAppleKey: false });
  assert.deepEqual(parseFlags(["--env", "test", "--admin-app", "--show-apple-key"]), { env: "test", renewApple: false, recordAppleUpload: undefined, alertFile: undefined, adminApp: true, showAppleKey: true });
  assert.throws(() => parseFlags(["--env", "test", "--renew-apple", "--show-apple-key"]), /one action/);
  assert.throws(() => parseFlags(["--env", "staging"]), /--env must be test or prod/);
  assert.throws(() => parseFlags(["--env", "test", "--renew-apple", "--record-apple-upload", "a"]), /one action/);
  assert.throws(() => parseFlags(["--env", "test", "--record-apple-upload", "c"]), /a or b/);
});

test("a passing run exits 0, prints one ok line per check and writes no alert", async (t) => {
  const { cli, dir } = setup(t, { env: "prod", rec: record("prod") });
  const alertFile = join(dir, "alert.md");
  const { code, stdout, stderr } = await cli(["--env", "prod", "--alert-file", alertFile]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(stdout.trim().split("\n").filter((line) => /^(ok|FAIL) /.test(line)).map((line) => line.split(":")[0]), ["ok graph-tenant", "ok entra-client-secret", "ok apple-secret-age", "ok azure-credit"]);
  assert.equal(stderr, "");
  assert.equal(existsSync(alertFile), false);
});

test("a failing read is an alert with a fixed phrase, and the other checks still run", async (t) => {
  const { go, cloud } = setup(t);
  cloud.passwordCredentials = undefined;
  const original = cloud.vault;
  cloud.vault = new Proxy(original, { get: (target, name) => (name === "apple-siwa-active-test" ? (() => { throw new Error("boom"); })() : target[name]) });
  const result = await go();
  assert.ok(failed(result).includes("apple-secret-age"));
  assert.ok(result.results.some(({ check }) => check === "entra-client-secret"));
});

// --- The workflow -----------------------------------------------------------------------------------------------

const workflow = readFileSync(new URL("../../.github/workflows/identity-checks.yml", import.meta.url), "utf8");

test("prod's run also watches the Azure subscription both tenants bill to, and test's doesn't", async (t) => {
  const { go: test } = setup(t);
  assert.deepEqual((await test()).results.map(({ check }) => check), ["graph-tenant", "entra-client-secret", "apple-secret-age"]);
  const { go, cloud } = setup(t, { env: "prod" });
  const seen = async (azure, at = NOW) => {
    cloud.azure = { state: "Enabled", spendingLimit: "On", spent: 3, ...azure };
    return (await go({ now: () => new Date(at).getTime() })).results.find(({ check }) => check === "azure-credit").code;
  };
  assert.equal(await seen({}), "ok");
  assert.equal(await seen({ state: "Disabled", spent: 150 }), "off");
  assert.equal(await seen({ spent: 74.99 }), "ok");
  assert.equal(await seen({ spent: 75 }), "low");
  assert.equal(await seen({ spendingLimit: "Off" }), "no-limit");
  assert.equal(await seen({ spendingLimit: "CurrentPeriodOff" }, "2026-12-25T06:00:00Z"), "ok");
  assert.equal(await seen({ spendingLimit: "CurrentPeriodOff" }, "2026-12-26T06:00:00Z"), "no-limit");
  assert.equal(await seen({ spent: undefined }), "unreadable");
});

test("the workflow runs daily at 06:00 UTC for both envs in the identity environment, from main only", () => {
  assert.match(workflow, /^ {4}- cron: "0 6 \* \* \*"$/m);
  assert.match(workflow, /^ {4}environment: identity$/m);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /- env: test\n\s+tenant: OURO_TENANT_ID_TEST\n\s+automation: OURO_AUTOMATION_CLIENT_ID_TEST/);
  assert.match(workflow, /- env: prod\n\s+tenant: OURO_TENANT_ID_PROD\n\s+automation: OURO_AUTOMATION_CLIENT_ID_PROD/);
  assert.match(workflow, /args=\(--env "\$ENV" /);
  assert.match(workflow, /node hosted\/infra\/identity-checks\.mjs "\$\{args\[@\]\}"/);
});

test("the workflow signs in twice: the checks identity for Azure, then the automation app for the tenant", async () => {
  const { CHECKS_IDENTITY } = await import("../infra/identity-record.mjs");
  const logins = [...workflow.matchAll(/uses: azure\/login@v2\n\s+with:\n((?:\s+[a-z-]+: .+\n)+)/g)].map((match) => match[1]);
  assert.equal(logins.length, 2);
  assert.match(logins[0], /client-id: \$\{\{ vars\.AZURE_CHECKS_CLIENT_ID \}\}/);
  assert.match(logins[0], /subscription-id: \$\{\{ vars\.AZURE_SUBSCRIPTION_ID \}\}/);
  assert.match(logins[1], /client-id: \$\{\{ vars\[matrix\.automation\] \}\}/);
  assert.match(logins[1], /tenant-id: \$\{\{ vars\[matrix\.tenant\] \}\}/);
  assert.match(logins[1], /allow-no-subscriptions: true/);
  assert.ok(workflow.includes(CHECKS_IDENTITY));
  assert.match(workflow, /id-token: write/);
});

test("the workflow renews Apple only under outcome A, test on the 1st and prod on the 2nd, or by dispatch", () => {
  assert.match(workflow, /\.apple\?\.outcome/);
  assert.match(workflow, /if \[ "\$outcome" = A \]/);
  assert.match(workflow, /renew_day=01\n\s+if \[ "\$ENV" = prod \]; then renew_day=02; fi/);
  assert.match(workflow, /date -u \+%d\)" = "\$renew_day"/);
  assert.match(workflow, /--renew-apple/);
});

test("on failure the workflow opens or comments on one identity-alert issue from the alert files only", () => {
  assert.match(workflow, /--alert-file "\$RUNNER_TEMP\/identity-alert-\$ENV\.md"/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /gh issue list --label identity-alert --state open/);
  assert.match(workflow, /gh issue comment "\$number" --body-file/);
  assert.match(workflow, /gh issue create --title "Identity checks failed" --label identity-alert --body-file/);
  // The issue body never takes the run's log.
  assert.ok(!/--body "\$\(/.test(workflow));
  // Every job's permissions start from none.
  assert.match(workflow, /^permissions: \{\}$/m);
});

test("an error that names the accountId reaches the run log with it masked", async (t) => {
  const { cloud, cli } = setup(t);
  Object.defineProperty(cloud, "passwordCredentials", { get: () => { throw new Error(`lookup for ${ACCOUNT} failed`); } });
  const { code, stdout, stderr } = await cli(["--env", "test"]);
  assert.notEqual(code, 0);
  assert.match(stdout, /lookup for <accountId> failed/);
  assert.ok(!`${stdout}${stderr}`.includes(ACCOUNT));
});

// --- Fix round 1 ----------------------------------------------------------------------------------------------------

test("C1: a slot whose key no longer matches its import fingerprint is never sent, and the date stays", async (t) => {
  const { go, cloud } = setup(t);
  // Slot b was replaced in Key Vault by hand (no import), so its tags describe another key.
  cloud.vault["apple-siwa-key-b-test"].value = KEY_A.replace("SLOTAAAAAA", "SLOTCCCCCC");
  const before = markerTag(cloud);
  const result = await go({ renewApple: true });
  assert.deepEqual(failed(result), ["apple-renewal"]);
  assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "unverified-key");
  assert.deepEqual(cloud.patches, []);
  assert.equal(markerTag(cloud), before);
});

test("C1: a slot with no recorded Key ID, or whose Key ID tag differs from the record, is never sent", async (t) => {
  for (const change of ["record-null", "tag-differs", "tag-missing", "fingerprint-missing", "both-missing"]) {
    const rec = record("test");
    if (change === "record-null") rec.apple.keyIds.b = null;
    // Neither the record nor the tag names a Key ID: still no proof of the pair.
    if (change === "both-missing") delete rec.apple.keyIds.b;
    const { go, cloud } = setup(t, { rec });
    if (change === "both-missing") delete cloud.vault["apple-siwa-key-b-test"].tags["key-id"];
    if (change === "tag-differs") cloud.vault["apple-siwa-key-b-test"].tags["key-id"] = "KEYIDNEWBB";
    if (change === "tag-missing") delete cloud.vault["apple-siwa-key-b-test"].tags["key-id"];
    if (change === "fingerprint-missing") delete cloud.vault["apple-siwa-key-b-test"].tags.fingerprint;
    const before = markerTag(cloud);
    const result = await go({ renewApple: true });
    assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "unverified-key", change);
    assert.deepEqual(cloud.patches, [], change);
    assert.equal(markerTag(cloud), before, change);
  }
});

test("C1: the live slot is verified the same way before a re-send", async (t) => {
  const { go, cloud } = setup(t);
  cloud.vault["apple-siwa-key-b-test"].tags.revoked = "true";
  cloud.vault["apple-siwa-key-a-test"].tags["key-id"] = "KEYIDOTHER";
  const result = await go({ renewApple: true });
  assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "unverified-key");
  assert.deepEqual(cloud.patches, []);
});

test("C1: renewed is reported only when the provider, read back, shows the new Key ID", async (t) => {
  const { go, cloud } = setup(t);
  cloud.patchIgnored = true;
  const before = markerTag(cloud);
  const result = await go({ renewApple: true });
  assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "unconfirmed");
  assert.equal(result.ok, false);
  assert.equal(markerTag(cloud), before);
  assert.deepEqual(cloud.sets, []);
});

test("Apple renewal reports local authentication and DNS failures as unsent", async (t) => {
  for (const [failure, host] of [
    ["ERROR: AADSTS700024: client assertion is not within its valid time range", "login.microsoftonline.com"],
    ["ERROR: User 'x' does not exist in MSAL token cache", "login.microsoftonline.com"],
    ["ERROR: Please run 'az login' to setup account.", "login.microsoftonline.com"],
    ["ERROR: Failed to resolve graph.microsoft.com", "graph.microsoft.com"],
    ["ERROR: HTTPSConnectionPool(host='graph.microsoft.com', port=443): NameResolutionError: getaddrinfo failed", "graph.microsoft.com"],
  ]) {
    const { go, cloud, logs } = setup(t);
    cloud.patchFailure = failure;
    const run = await go({ renewApple: true });
    assert.equal(run.results.find(({ check }) => check === "apple-renewal").code, "unreached");
    assert.ok(logs.some((line) => line.includes("wasn't sent") && line.includes(host) && line.includes("--renew-apple")));
    assert.deepEqual(cloud.sets, []);
  }
});

test("Apple renewal does not mistake Graph's answers for local authentication failures", async (t) => {
  for (const [failure, expected] of [
    ['ERROR: Bad Request({"message":"AADSTS700024"})', "refused"],
    ['ERROR: Bad Request({"message":"The limit is 512 characters."})', "refused"],
    ['ERROR: Service Unavailable({"message":"AADSTS700024"}) HTTP 503', "unclear"],
    ["ERROR: (ServiceUnavailable) Trace ID AADSTS50196", "unclear"],
    ["ERROR: AADSTS700024\nERROR: Connection reset while sending to graph.microsoft.com", "unclear"],
    ["ERROR: Failed to resolve graph.microsoft.com after timeout while reading response", "unclear"],
  ]) {
    const { go, cloud } = setup(t);
    cloud.patchFailure = failure;
    const run = await go({ renewApple: true });
    assert.equal(run.results.find(({ check }) => check === "apple-renewal").code, expected);
  }
});

test("Apple renewal treats a socket hang up as unclear even alongside a refusal", async (t) => {
  const { go, fake, cloud } = setup(t);
  const runner = async (cmd, args, options) => {
    if (args[0] === "rest" && args.includes("patch")) {
      throw Object.assign(new Error("socket hang up"), { stderr: "ERROR: Bad Request" });
    }
    return fake.runner(cmd, args, options);
  };
  const run = await go({ renewApple: true, runner });
  assert.equal(run.results.find(({ check }) => check === "apple-renewal").code, "unclear");
  assert.deepEqual(cloud.sets, []);
});

test("I4: when the provider's Key ID matches neither recorded key, or Graph shows none, nothing is sent (live-unknown)", async (t) => {
  for (const keyId of ["KEYIDZZZZZ", undefined]) {
    const { go, cloud } = setup(t);
    if (keyId) cloud.provider.keyId = keyId;
    else delete cloud.provider.keyId;
    const before = markerTag(cloud);
    const result = await go({ renewApple: true });
    assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "live-unknown");
    assert.deepEqual(cloud.patches, []);
    assert.equal(markerTag(cloud), before);
  }
});

test("a revoked tag counts by its presence, whatever its value", async (t) => {
  const { go, cloud } = setup(t);
  cloud.vault["apple-siwa-key-b-test"].tags.revoked = "";
  const result = await go({ renewApple: true });
  assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "resent-live");
  assert.ok(!cloud.patches.some(({ keyId }) => keyId === "KEYIDBBBBB"));
});

test("I2: --record-apple-upload refuses under outcome A, and refuses a slot already recorded as live", async (t) => {
  const underA = setup(t);
  const a = await underA.go({ recordAppleUpload: "a" });
  assert.equal(a.results.find(({ check }) => check === "apple-upload").code, "not-outcome-b");
  assert.deepEqual(underA.cloud.sets, []);
  // Under B, the marker says slot a is live and Graph still shows a: no upload of the other slot happened.
  const { go, cloud } = setup(t, { rec: record("test", { outcome: "B" }) });
  cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = iso(NOW - 165 * DAY);
  const same = await go({ recordAppleUpload: "a" });
  assert.equal(same.results.find(({ check }) => check === "apple-upload").code, "no-change");
  assert.equal(same.ok, false);
  assert.equal(markerTag(cloud), iso(NOW - 165 * DAY));
  assert.deepEqual(cloud.sets, []);
  // After Ari uploads slot b's key, Graph shows b's Key ID: that is recorded.
  cloud.provider.keyId = "KEYIDBBBBB";
  const uploaded = await go({ recordAppleUpload: "b" });
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded.results));
  assert.equal(cloud.vault["apple-siwa-active-test"].value, "b");
  assert.equal(markerTag(cloud), iso(NOW));
});

test("I3: the Entra check judges the credential Key Vault holds, by the keyId tagged at write time", async (t) => {
  const { go, cloud } = setup(t);
  // The secret in use is the older one ending in 5 days; a newer appended credential must not hide it.
  cloud.vault["entra-client-secret-test"].tags["key-id"] = "k-old";
  const soon = await go();
  const entry = soon.results.find(({ check }) => check === "entra-client-secret");
  assert.equal(entry.code, "ends-soon");
  assert.deepEqual(entry.dates, ["2026-10-15"]);
  // An untagged secret, or a tag naming a credential the app no longer has, can't be judged: alert.
  delete cloud.vault["entra-client-secret-test"].tags["key-id"];
  assert.equal((await go()).results.find(({ check }) => check === "entra-client-secret").code, "unidentified");
  cloud.vault["entra-client-secret-test"].tags["key-id"] = "k-gone";
  assert.equal((await go()).results.find(({ check }) => check === "entra-client-secret").code, "unidentified");
  delete cloud.vault["entra-client-secret-test"];
  assert.equal((await go()).results.find(({ check }) => check === "entra-client-secret").code, "unidentified");
});

test("I3: the Entra secret's value is never read, only its tags", async (t) => {
  const { go, fake } = setup(t);
  await go();
  const reads = fake.calls.filter(({ args }) => args.includes("entra-client-secret-test"));
  assert.ok(reads.length >= 1);
  for (const { args } of reads) assert.equal(args[args.indexOf("--query") + 1], "tags");
});

test("no recorded Apple date is an alert whose run-log line gives the command that records a true one", async (t) => {
  for (const [outcome, fix] of [["A", "--renew-apple --admin-app"], [null, "--record-apple-upload <that slot> --admin-app"]]) {
    const { go, cloud, logs } = setup(t, { rec: record("test", { outcome }) });
    delete cloud.vault["apple-siwa-active-test"];
    const result = await go();
    assert.equal(result.results.find(({ check }) => check === "apple-secret-age").code, "unrecorded");
    const line = logs.find((entry) => entry.startsWith("apple-secret-age:"));
    assert.ok(line?.includes(`--env test ${outcome === "A" ? fix : "--show-apple-key"}`) && line.includes(fix), line);
  }
});

test("a Key Vault refusal is unreadable, not unrecorded, though its text says the assignment was not found", async (t) => {
  const { go, cloud, logs } = setup(t);
  const refusal = new CallFailed("az keyvault secret show failed", "ERROR: (Forbidden) Caller is not authorized to perform action on resource.\nAssignment: (not found)\nCode: Forbidden");
  cloud.vault = new Proxy(cloud.vault, { get: (target, name) => (name === "apple-siwa-active-test" ? (() => { throw refusal; })() : target[name]) });
  const entry = (await go()).results.find(({ check }) => check === "apple-secret-age");
  assert.equal(entry.code, "unreadable");
  assert.ok(!logs.some((line) => line.startsWith("apple-secret-age:")), "no upload advice for a refused read");
});

test("an apple-renewed-at later than now is an alert, not a pass", async (t) => {
  const { go, cloud } = setup(t);
  cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = "2099-01-01T00:00:00Z";
  const entry = (await go()).results.find(({ check }) => check === "apple-secret-age");
  assert.equal(entry.code, "future");
  assert.equal(entry.ok, false);
  // A few minutes of clock skew is not.
  cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = iso(NOW + 5 * 60 * 1000);
  assert.equal((await go()).results.find(({ check }) => check === "apple-secret-age").code, "ok");
});

test("thresholds: exactly 30 days out alerts and a moment more doesn't, for both secrets", async (t) => {
  const { go, cloud } = setup(t);
  cloud.passwordCredentials[1].endDateTime = iso(NOW + 30 * DAY);
  assert.equal((await go()).results.find(({ check }) => check === "entra-client-secret").code, "ends-soon");
  cloud.passwordCredentials[1].endDateTime = iso(NOW + 30 * DAY + 60_000);
  assert.equal((await go()).results.find(({ check }) => check === "entra-client-secret").code, "ok");
  cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = "2026-05-10T06:00:00.000Z"; // ends 2026-11-10T06:00, 31 days
  assert.equal((await go()).results.find(({ check }) => check === "apple-secret-age").code, "ok");
  cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = "2026-05-09T06:00:00.000Z"; // ends 2026-11-09T06:00, 30 days
  assert.equal((await go()).results.find(({ check }) => check === "apple-secret-age").code, "ends-soon");
});

// The workflow's security-relevant lines, pinned (review finding 9).
const section = (text, start, end) => text.slice(text.indexOf(start), end ? text.indexOf(end, text.indexOf(start)) : undefined);

test("the workflow's triggers are only the schedule and dispatch", () => {
  const on = section(workflow, "\non:\n", "\npermissions:");
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1]), ["schedule", "workflow_dispatch"]);
});

test("the workflow's permissions, checkout, and concurrency are pinned", () => {
  const check = section(workflow, "\n  check:\n", "\n  alert:\n");
  const alert = section(workflow, "\n  alert:\n");
  assert.match(check, /\n {4}permissions:\n {6}contents: read\n {6}id-token: write\n {4}strategy:/);
  assert.match(alert, /\n {4}permissions:\n {6}issues: write\n {4}steps:/);
  assert.ok(!/id-token|contents: write|environment:/.test(alert));
  assert.equal((workflow.match(/permissions:/g) ?? []).length, 3);
  assert.match(check, /uses: actions\/checkout@v4\n\s+with:\n\s+persist-credentials: false/);
  assert.match(workflow, /\nconcurrency:\n {2}group: identity-checks\n {2}cancel-in-progress: false\n/);
});

// --- Task 7 re-review Minors (Task 8) ----------------------------------------------------------------------------

test("Minor 1: a recorded Key ID that is null or missing never matches a provider that shows none, so nothing is sent", async (t) => {
  // Graph may show the provider's keyId as null or leave it out; a record slot may be null or absent.
  for (const [recorded, shown] of [["null", "null"], ["absent", "absent"], ["null", "absent"], ["absent", "null"]]) {
    for (const slot of ["a", "b"]) {
      const rec = record("test");
      if (recorded === "null") rec.apple.keyIds[slot] = null;
      else delete rec.apple.keyIds[slot];
      const { go, cloud } = setup(t, { rec });
      if (shown === "null") cloud.provider.keyId = null;
      else delete cloud.provider.keyId;
      const before = markerTag(cloud);
      const result = await go({ renewApple: true });
      assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "live-unknown", `${recorded}/${shown}/${slot}`);
      assert.deepEqual(cloud.patches, [], "no PATCH when neither recorded Key ID is the provider's");
      assert.equal(markerTag(cloud), before);
    }
  }
});

test("Minor 1: --record-apple-upload doesn't match a null recorded Key ID with a provider that shows none", async (t) => {
  const rec = record("test", { outcome: "B" });
  rec.apple.keyIds.b = null;
  const { go, cloud } = setup(t, { rec });
  delete cloud.vault["apple-siwa-active-test"];
  cloud.provider.keyId = null;
  const result = await go({ recordAppleUpload: "b" });
  assert.equal(result.results.find(({ check }) => check === "apple-upload").code, "mismatch");
  assert.deepEqual(cloud.sets, []);
});

test("Minor 2: a renewal date more than 5 minutes ahead is an alert; up to 5 minutes is clock skew", async (t) => {
  const { go, cloud } = setup(t);
  const code = async (ms) => {
    cloud.vault["apple-siwa-active-test"].tags["apple-renewed-at"] = iso(NOW + ms);
    return (await go()).results.find(({ check }) => check === "apple-secret-age").code;
  };
  assert.equal(await code(5 * 60 * 1000), "ok");
  assert.equal(await code(5 * 60 * 1000 + 1000), "future");
  assert.equal(await code(6 * 60 * 1000), "future");
  assert.equal(await code(DAY), "future");
});

test("Minor 4: the Entra phrases name the credential Key Vault holds, not the newest one", async (t) => {
  for (const [code, text] of Object.entries(ALERT_PHRASES["entra-client-secret"])) {
    assert.doesNotMatch(text, /newest/, `${code}: ${text}`);
  }
  const { cloud, cli } = setup(t);
  cloud.passwordCredentials[1].endDateTime = iso(NOW + 29 * DAY);
  const { stderr } = await cli(["--env", "test"]);
  assert.match(stderr, /entra-client-secret: the client secret Key Vault holds \(its key-id tag\) ends 2026-11-08, within 30 days/);
});

// --- The live spike (2026-10-11) ------------------------------------------------------------------------------------

test("spike: Graph takes certificateData as the .p8's Base64 body only, so the renewal strips the PEM lines and line breaks", async (t) => {
  const { go, cloud, fake } = setup(t);
  const result = await go({ renewApple: true });
  assert.equal(result.ok, true, JSON.stringify(result.results));
  assert.equal(cloud.patches[0].certificateData, BODY_B);
  assert.doesNotMatch(cloud.patches[0].certificateData, /-----|\n/);
  // The key still leaves only through the PATCH's stdin.
  assert.ok(!fake.calls.some(({ args }) => args.some((arg) => arg.includes(BODY_B))));
});

test("spike: a key that isn't a Base64 PEM body is refused before any PATCH", async (t) => {
  const { appleCertificateData } = await import("../infra/identity-record.mjs");
  assert.equal(appleCertificateData(KEY_A), BODY_A);
  assert.equal(appleCertificateData(`${KEY_A.replace(/\n/g, "\r\n")}`), BODY_A);
  assert.equal(appleCertificateData(BODY_A), BODY_A);
  for (const bad of ["", "-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----\n", "-----BEGIN PRIVATE KEY-----\nnot base64!\n-----END PRIVATE KEY-----\n"]) {
    assert.throws(() => appleCertificateData(bad), (error) => !error.message.includes("not base64") && /Base64/.test(error.message));
  }
});

test("spike: the Apple provider has a GUID id in an external tenant, and is found by its type when the record names none", async (t) => {
  const rec = record("test");
  delete rec.apple.providerId;
  const { go, cloud, fake } = setup(t, { rec });
  const result = await go({ renewApple: true });
  assert.equal(result.ok, true, JSON.stringify(result.results));
  assert.equal(cloud.patches.length, 1);
  const patch = fake.calls.find(({ args }) => args[0] === "rest" && args.includes("patch"));
  assert.equal(patch.args[patch.args.indexOf("--url") + 1], `${GRAPH}identity/identityProviders/${APPLE_PROVIDER_ID}`);
});

// A machine where az is the operator's own sign-in: its delegated token can't reach the Apple provider.
function localCloud(env = "test") {
  const cloud = healthyCloud(env);
  cloud.delegatedAz = true;
  cloud.keychain = { [`ouro-identity-admin-${env === "prod" ? PROD_TENANT : TENANT}`]: { account: ADMIN_APP_ID, password: ADMIN_SECRET } };
  return cloud;
}

test("spike 3: under the operator's own az sign-in the renewal can't reach the Apple provider through az rest", async (t) => {
  const { go, cloud } = setup(t, { cloud: localCloud() });
  const result = await go({ renewApple: true });
  assert.equal(result.results.find(({ check }) => check === "apple-renewal").code, "unreadable");
  assert.deepEqual(cloud.patches, []);
});

test("spike 3: with --admin-app, every Graph call goes through the admin app's app-only token from the keychain, and its secret shows nowhere", async (t) => {
  const { cli, cloud, fake } = setup(t, { cloud: localCloud() });
  const { code, stdout, stderr } = await cli(["--env", "test", "--renew-apple", "--admin-app"]);
  assert.equal(code, 0, stdout + stderr);
  assert.equal(cloud.patches.length, 1);
  assert.equal(cloud.patches[0].certificateData, BODY_B);
  assert.ok(!fake.calls.some(({ cmd, args }) => cmd === "az" && args[0] === "rest"), "no az rest");
  assert.ok(fake.calls.some(({ cmd, args }) => cmd === "fetch" && args[0] === "PATCH" && args[1].endsWith(`identity/identityProviders/${APPLE_PROVIDER_ID}`)));
  // The secret goes only into the token request's body.
  const shown = [stdout, stderr, ...fake.calls.map(({ cmd, args }) => [cmd, ...args].join(" "))].join("\n");
  assert.ok(!shown.includes(ADMIN_SECRET));
  const bodies = fake.calls.filter(({ input }) => input?.includes(ADMIN_SECRET) || (typeof input === "string" && new URLSearchParams(input).get("client_secret") === ADMIN_SECRET));
  assert.ok(!shown.includes(encodeURIComponent(ADMIN_SECRET).replace(/~/g, "%7E")));
  assert.deepEqual(bodies.map(({ args }) => args[1]), [`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`]);
});

test("with --admin-app, a connection that was never made is tried again after a pause", async (t) => {
  const { go, fake } = setup(t, { cloud: localCloud() });
  const pauses = [];
  let failures = 2;
  const fetch = async (url, options) => {
    if (failures-- > 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    return fake.fetch(url, options);
  };
  const { results } = await go({ adminApp: true, fetch, sleep: async (ms) => pauses.push(ms) });
  assert.equal(results.find(({ check }) => check === "graph-tenant").code, "ok");
  assert.deepEqual(pauses, [5_000, 5_000]);
});

for (const [what, tries, code, fail] of [
  ["never connected", 6, "unreached", () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
  }],
  ["lost its answer", 1, "unclear", () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }) });
  }],
  ["failed on Graph's side", 1, "unclear", () => new Response(JSON.stringify({ error: { code: "ServiceError", message: "keyId" } }), { status: 503 })],
]) {
  test(`with --admin-app, a renewal that ${what} names the host and doesn't say Graph refused it`, async (t) => {
    const { go, cloud, fake, logs } = setup(t, { cloud: localCloud() });
    let patches = 0;
    const fetch = async (url, options) => {
      if (options.method !== "PATCH") return fake.fetch(url, options);
      patches += 1;
      return fail();
    };
    const run = await go({ renewApple: true, adminApp: true, fetch, sleep: async () => {} });
    const renewal = run.results.find(({ check }) => check === "apple-renewal");
    assert.equal(renewal.code, code);
    assert.equal(patches, tries);
    assert.deepEqual(cloud.sets, []);
    const shown = [...logs, phraseOf(renewal)].join("\n");
    assert.match(shown, /graph\.microsoft\.com/);
    assert.doesNotMatch(shown, /refused|did not accept/);
  });
}

test("a renewal Graph turned down, whose new sign-in then fails, names the sign-in host and isn't unclear", async (t) => {
  const { go, cloud, fake, logs } = setup(t, { cloud: localCloud() });
  let turnedDown = false;
  const fetch = async (url, options) => {
    if (options.method === "PATCH") {
      turnedDown = true;
      return new Response("{}", { status: 401 });
    }
    return turnedDown && url.includes("/token") ? new Response("", { status: 503 }) : fake.fetch(url, options);
  };
  const run = await go({ renewApple: true, adminApp: true, fetch, sleep: async () => {} });
  assert.equal(run.results.find(({ check }) => check === "apple-renewal").code, "unreached");
  assert.match(logs.join("\n"), /login\.microsoftonline\.com/);
  assert.doesNotMatch(logs.join("\n"), /may or may not/);
  assert.deepEqual(cloud.sets, []);
});

test("a renewal through az that gets no clear answer isn't called a refusal", async (t) => {
  for (const failure of ["ERROR: Service Unavailable({})", "ERROR: Service Unavailable", "ERROR: Gateway Timeout", 12345, "ERROR: HTTPSConnectionPool(host='graph.microsoft.com', port=443): Read timed out."]) {
    const { go, cloud, logs } = setup(t);
    cloud.patchFailure = failure;
    const run = await go({ renewApple: true });
    assert.equal(run.results.find(({ check }) => check === "apple-renewal").code, "unclear");
    assert.doesNotMatch(logs.join("\n"), /did not accept/);
  }
});

test("spike 3: --admin-app refuses a token for another tenant, and a missing keychain secret, before any other check", async (t) => {
  const wrong = setup(t, { cloud: localCloud() });
  wrong.cloud.adminTokenTenant = OTHER_TENANT;
  const result = await wrong.go({ adminApp: true });
  assert.deepEqual(result.results.map(({ check, code }) => `${check}:${code}`), ["graph-tenant:wrong-tenant"]);
  const missing = setup(t, { cloud: localCloud() });
  missing.cloud.keychain = {};
  const none = await missing.go({ adminApp: true });
  assert.deepEqual(none.results.map(({ check, code }) => `${check}:${code}`), ["graph-tenant:no-admin-secret"]);
  assert.match(phraseOf(none.results[0]), /keychain/);
});

test("spike 3: --show-apple-key prints the Key ID and slot the Apple provider uses, and nothing else", async (t) => {
  const { cli, cloud } = setup(t, { cloud: localCloud() });
  const { code, stdout } = await cli(["--env", "test", "--show-apple-key", "--admin-app"]);
  assert.equal(code, 0);
  assert.match(stdout, /^apple-provider: Key ID KEYIDAAAAA \(slot a\)$/m);
  cloud.provider.keyId = "SOMEOTHERK";
  const other = await cli(["--env", "test", "--show-apple-key", "--admin-app"]);
  assert.equal(other.code, 1);
  assert.match(other.stdout, /^apple-provider: Key ID SOMEOTHERK \(neither recorded slot\)$/m);
});
