// provision-identity.mjs against a recording fake runner (fixtures/fake-cloud.mjs). Nothing here reaches Azure,
// Graph or GitHub. These cover Review Focus 8 and Task 3 review I4 (the key subcommands' wiring and the
// no-key-in-output test).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "../src/auth/seal.js";
import { keysStartupLine, readConfig } from "../src/main.js";
import { createMemoryStore } from "../src/accounts/memory-store.js";
import { hashToken } from "../src/accounts/invites.js";
import { plan, run, parseFlags } from "../infra/provision-identity.mjs";
import { addContainerApp, APPLE_TYPE, createFakeRunner, emptyCloud, GRAPH_ROLES, GRAPH_SP_ID, OPERATOR, OPERATOR_TOKEN, TEST_TENANT, VAULT_ID } from "./fixtures/fake-cloud.mjs";
import { defaultRunner } from "../infra/provision-identity.mjs";

const shownFixture = JSON.parse(readFileSync(new URL("./fixtures/containerapp-shown.json", import.meta.url), "utf8"));
const NOW = Date.parse("2026-11-01T00:00:00Z");
const APPLE_KEY = "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgAPPLEKEYMATERIAL\n-----END PRIVATE KEY-----\n";
const SIGNING = "5".repeat(64);
const APP_SECRETS = { "desk-app-id": "123456", "desk-app-client-id": "Iv23liCLIENTID", "desk-app-client-secret": "c0ffee".repeat(7), "desk-app-key": "-----BEGIN RSA PRIVATE KEY-----\nAPPKEYMATERIAL\n-----END RSA PRIVATE KEY-----\n" };

function setup(t, { env = "test", record = {}, cloud = emptyCloud() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-provision-identity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recordDir = join(dir, "records");
  const home = join(dir, "home");
  for (const path of [recordDir, home]) mkdirSync(path, { recursive: true });
  const base = {
    env,
    tenant: { name: env === "test" ? "ourobottest" : "ourobot" },
    apple: { outcome: "A", developerId: "TEAMID1234", serviceId: "bot.ouro.identity.test", appId: "bot.ouro.identity.testapp", keyIds: { a: "KEYIDAAAAA", b: "KEYIDBBBBB" } },
    ...record,
  };
  writeFileSync(join(recordDir, `identity-${env}.json`), JSON.stringify(base));
  cloud.probeCommand = "probe";
  cloud.openerCommand = "opener";
  const fake = createFakeRunner(cloud);
  const logs = [];
  // The accounts store refuses the operator (HTTP 403, as Table Storage does) until it holds Storage Table Data
  // Contributor on the env's storage account; `storeRefusals` more calls after that are refused too (propagation).
  const memory = createMemoryStore();
  let storeRefusals = 0;
  let wasGranted = false;
  const store = new Proxy(memory, {
    get(target, name) {
      const method = target[name];
      if (typeof method !== "function") return method;
      return async (...args) => {
        if (cloud.storeRbac) {
          const granted = cloud.roles.some((role) => role.principalId === OPERATOR && role.role === "Storage Table Data Contributor" && /storageAccounts\/stouroa/.test(role.scope));
          if (granted && !wasGranted) storeRefusals = cloud.storePropagation ?? 0;
          wasGranted = granted;
          if (!granted || storeRefusals-- > 0) throw new Error(`${String(name)} on table accounts (HTTP 403 AuthorizationPermissionMismatch)`);
        }
        return method.apply(target, args);
      };
    },
  });
  const go = (flags = {}, options = {}) =>
    run({
      env,
      flags,
      runner: fake.runner,
      fetch: fake.fetch,
      log: (line) => logs.push(line),
      home,
      now: () => NOW,
      recordDir,
      openStore: async () => store,
      sleep: async () => {},
      probeCommand: { cmd: "probe", args: [] },
      openerCommand: { cmd: "opener", args: [] },
      ...options,
    });
  const readRecord = () => JSON.parse(readFileSync(join(recordDir, `identity-${env}.json`), "utf8"));
  return { dir, home, recordDir, fake, logs, store, go, readRecord, cloud };
}

// Everything a run showed or passed on: its log lines, every child's argv, and every stdin that isn't meant to
// carry a secret (writes of secrets go through stdin, which is how they are kept out of argv).
const everythingShown = ({ logs, fake }) => [...logs, ...fake.calls.map(({ cmd, args }) => [cmd, ...args].join(" "))].join("\n");
const writes = (fake) => fake.calls.filter(({ write }) => write);
const assertNoneOf = (text, secrets) => {
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `a secret appeared: ${secret.slice(0, 6)}…`);
    const firstLine = secret.split("\n").find((line) => line.length > 12 && !line.startsWith("-----"));
    if (firstLine) assert.ok(!text.includes(firstLine), "a secret's line appeared");
  }
};

function withAppleKeyInVault(cloud, slot = "a") {
  // As --apple-key-file leaves it: tagged with its Key ID and fingerprint (Task 7 review C1).
  cloud.vault.secrets[`apple-siwa-key-${slot}-test`] = { value: APPLE_KEY, tags: { "key-id": slot === "a" ? "KEYIDAAAAA" : "KEYIDBBBBB", fingerprint: fingerprint(APPLE_KEY) } };
  return cloud;
}

// A staging app and production app in the fake cloud, as the gateway would log at start.
function gatewayLine({ secrets, shown }) {
  const env = {};
  for (const entry of shown.properties.template.containers[0].env) env[entry.name] = entry.secretRef ? secrets[entry.secretRef] : entry.value;
  const keys = {};
  for (const name of ["DESK_SIGNING_KEY", "DESK_CLIENT_KEY", "DESK_SIGNING_KEY_PREVIOUS", "DESK_SIGNING_KEY_PREVIOUS_UNTIL"]) if (env[name] !== undefined) keys[name] = env[name];
  return `2026-11-01T00:00:00Z desk-hosted: ${keysStartupLine(readConfig({ ...keys, CONTAINER_APP_REVISION: shown.properties.latestReadyRevisionName }))}`;
}
function addStaging(cloud, { shown, secrets, logsLine = true } = {}) {
  const app = addContainerApp(cloud, { name: "ouro-desk-hosted-staging", shown, secrets, readYaml: (path) => readFileSync(path, "utf8") });
  if (logsLine) app.logs.push({ revision: shown.properties.latestReadyRevisionName, text: gatewayLine(app) });
  app.onUpdate = (updated) => {
    // A template change starts a new revision, which logs its own keys line when its image does.
    const number = Number(updated.shown.properties.latestReadyRevisionName.split("--")[1] ?? 0) + 1;
    updated.shown.properties.latestReadyRevisionName = `ouro-desk-hosted-staging--${String(number).padStart(7, "0")}`;
    if (logsLine) updated.logs.push({ revision: updated.shown.properties.latestReadyRevisionName, text: gatewayLine(updated) });
  };
  return app;
}
// Staging as provision.sh creates it on today's image: a signing key and no client key.
function todaysShown() {
  const shown = structuredClone(shownFixture);
  shown.properties.configuration.secrets = shown.properties.configuration.secrets.filter(({ name }) => !["desk-client-key", "desk-signing-key-previous", "entra-client-secret"].includes(name));
  shown.properties.template.containers[0].env = shown.properties.template.containers[0].env.filter(({ name }) => !["DESK_CLIENT_KEY", "DESK_SIGNING_KEY_PREVIOUS", "DESK_SIGNING_KEY_PREVIOUS_UNTIL", "DESK_ENTRA_CLIENT_SECRET"].includes(name));
  return shown;
}

// --- Dry run and idempotence ------------------------------------------------------------------------------------

test("a dry run makes no write call and prints each would-be write with every secret-bearing argument shown as ***", async (t) => {
  const { go, fake, logs } = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await go({ dryRun: true });
  assert.deepEqual(writes(fake), []);
  const shown = logs.join("\n");
  assert.match(shown, /would run: az ad app create --display-name ouro-desk-hosted /);
  assert.match(shown, /would run: az ad app credential reset .*--append.*\n.*would run: az keyvault secret set .*--file \/dev\/stdin.*\(stdin: \*\*\*\)/);
  // Until the admin app can sign in, the tenant's own settings are unknown, not planned as missing (round 2, m2).
  assert.match(shown, /==> email code, Apple provider and user flow: unknown until the ouro-identity-admin app can sign in/);
  assert.match(shown, /would run: az ad app credential reset --id <ouro-identity-admin appId once created> --append .*\n.*would run: security -i \(stdin: \*\*\*\)/);
  assert.match(shown, /The ouro-identity-admin app can't sign in yet, so this dry run can't read the tenant's email code, Apple provider or user flow/);
  assert.match(shown, /would run: gh api -X PUT repos\/ourostack\/desk\/environments\/identity/);
  assert.match(shown, /would run: az storage account create -n stouroacctstest261e0b .*--sku Standard_ZRS.*--min-tls-version TLS1_2.*--allow-shared-key-access false/);
  assertNoneOf(everythingShown({ logs, fake }), [APPLE_KEY]);
  // A dry run reads the Apple key only when it would really send it, so not at all.
  assert.ok(!fake.calls.some(({ args }) => args.includes("apple-siwa-key-a-test")));
});

test("a second run on a fully reconciled state makes no writes", async (t) => {
  const { go, fake, readRecord } = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  addContainerApp(fake.cloud, { name: "ouro-desk-hosted", shown: { ...shownFixture, id: "/subscriptions/s/containerApps/ouro-desk-hosted" }, secrets: {} });
  addContainerApp(fake.cloud, { name: "ouro-desk-hosted-staging", shown: shownFixture, secrets: {} });
  await go();
  assert.ok(writes(fake).length > 10);
  const firstRecord = readRecord();
  fake.calls.length = 0;
  await go();
  assert.deepEqual(writes(fake).map(({ args }) => args.slice(0, 4).join(" ")), []);
  assert.deepEqual(readRecord(), firstRecord);
});

test("plan() lists only the missing pieces for a given state", () => {
  const steps = plan({ env: "test", state: { tenant: { id: TEST_TENANT, name: "ourobottest" }, email: { state: "enabled", allowExternalIdToUseEmailOtp: "enabled" } } });
  const names = steps.map(({ name }) => name);
  assert.ok(!names.includes("email one-time code"));
  assert.ok(names.includes("storage account"));
});

// --- Apple key import -------------------------------------------------------------------------------------------

function appleFile(dir, keyId = "KEYIDAAAAA") {
  const file = join(dir, `AuthKey_${keyId}.p8`);
  writeFileSync(file, APPLE_KEY, { mode: 0o600 });
  return file;
}

test("the key is sent only through input", async (t) => {
  const context = setup(t);
  const file = appleFile(context.dir);
  await context.go({ appleKeyFile: file, appleKeySlot: "a" });
  const set = context.fake.calls.find(({ args }) => args[0] === "keyvault" && args[2] === "set");
  assert.deepEqual(set.args.slice(0, 7), ["keyvault", "secret", "set", "--vault-name", "kv-ouro-identity-261e0b", "--name", "apple-siwa-key-a-test"]);
  assert.ok(set.args.includes("/dev/stdin"));
  assert.equal(set.input, APPLE_KEY);
  assertNoneOf(everythingShown(context), [APPLE_KEY]);
});

test("the revoked tag on that slot is cleared", async (t) => {
  const cloud = emptyCloud();
  cloud.vault.secrets["apple-siwa-key-a-test"] = { value: "old", tags: { revoked: "2026-10-30" } };
  const context = setup(t, { cloud });
  await context.go({ appleKeyFile: appleFile(context.dir), appleKeySlot: "a" });
  assert.equal(cloud.vault.secrets["apple-siwa-key-a-test"].tags.revoked, undefined);
  assert.ok(cloud.vault.secrets["apple-siwa-key-a-test"].tags["imported-at"]);
});

test("the file is deleted only after the fake Key Vault confirms the write", async (t) => {
  const context = setup(t);
  const file = appleFile(context.dir);
  let existedAtConfirm = null;
  const runner = context.fake.runner;
  const watching = async (cmd, args, options) => {
    if (args[0] === "keyvault" && args[2] === "show" && args.includes("value")) existedAtConfirm = existsSync(file);
    return runner(cmd, args, options);
  };
  await context.go({ appleKeyFile: file, appleKeySlot: "a" }, { runner: watching });
  assert.equal(existedAtConfirm, true);
  assert.equal(existsSync(file), false);
});

test("the file is kept when the write fails or with --keep-file", async (t) => {
  const failing = emptyCloud();
  failing.failKeyVaultWrites = true;
  const first = setup(t, { cloud: failing });
  const file = appleFile(first.dir);
  await assert.rejects(first.go({ appleKeyFile: file, appleKeySlot: "a" }));
  assert.ok(existsSync(file));

  const corrupt = emptyCloud();
  corrupt.corruptKeyVaultWrites = true;
  const second = setup(t, { cloud: corrupt });
  const secondFile = appleFile(second.dir);
  await assert.rejects(second.go({ appleKeyFile: secondFile, appleKeySlot: "a" }), /does not match/);
  assert.ok(existsSync(secondFile));

  const third = setup(t);
  const kept = appleFile(third.dir, "KEYIDBBBBB");
  await third.go({ appleKeyFile: kept, appleKeySlot: "b", keepFile: true });
  assert.ok(existsSync(kept));
  assert.equal(third.cloud.vault.secrets["apple-siwa-key-b-test"].value, APPLE_KEY);
});

const brokenReply = "ERROR: HTTP/1.1 403\nConnection broken: IncompleteRead(0 bytes read, 250 more expected)";

test("an incomplete vault reply during Apple import keeps the file without writing twice", async (t) => {
  const context = setup(t);
  const file = appleFile(context.dir);
  const runner = async (cmd, args, options) => {
    const result = await context.fake.runner(cmd, args, options);
    if (isCall(args, "keyvault secret set")) throw Object.assign(new Error(options.input), { stderr: brokenReply });
    return result;
  };
  await assert.rejects(context.go({ appleKeyFile: file, appleKeySlot: "a" }, { runner }), (error) => {
    assert.match(error.message, /may have saved.*file was kept/);
    assertNoneOf(error.message, [APPLE_KEY]);
    return true;
  });
  assert.ok(existsSync(file));
  assert.equal(context.fake.calls.filter(({ args }) => isCall(args, "keyvault secret set")).length, 1);
});

// --- Gateway secret and copies ----------------------------------------------------------------------------------

test("the gateway secret is created with --append and written without a trailing newline, and appears in no argv or output", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const reset = context.fake.calls.find(({ args }) => args.slice(0, 4).join(" ") === "ad app credential reset");
  assert.ok(reset.args.includes("--append"));
  const secret = context.cloud.lastGatewaySecret;
  assert.equal(context.cloud.vault.secrets["entra-client-secret-test"].value, secret);
  const set = context.fake.calls.find(({ args }) => args.includes("entra-client-secret-test") && args[2] === "set");
  assert.equal(set.input, secret);
  assertNoneOf(everythingShown(context), [secret]);
});

test("--copy-app-secrets reads with --query value, writes through the YAML builder, and logs only fingerprints", async (t) => {
  const context = setup(t);
  addContainerApp(context.cloud, { name: "ouro-desk-hosted", shown: { ...shownFixture, name: "ouro-desk-hosted" }, secrets: Object.fromEntries(Object.entries(APP_SECRETS).map(([name, value]) => [name, value])) });
  // The fake's -o tsv adds one newline to each value, as az does.
  const staging = addStaging(context.cloud, { shown: shownFixture, secrets: { "desk-app-id": "unset", "desk-app-client-id": "unset", "desk-app-client-secret": "unset", "desk-app-key": "unset", "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await context.go({ copyAppSecrets: true });
  const reads = context.fake.calls.filter(({ args }) => args[1] === "secret" && args[2] === "show");
  assert.equal(reads.length, 4);
  for (const read of reads) {
    assert.ok(read.args.includes("ouro-desk-hosted"));
    assert.deepEqual(read.args.slice(read.args.indexOf("--query"), read.args.indexOf("--query") + 4), ["--query", "value", "-o", "tsv"]);
  }
  assert.equal(staging.updates.length, 1);
  for (const [name, value] of Object.entries(APP_SECRETS)) {
    // The PEM keeps its own last newline; only az's one is trimmed.
    assert.equal(staging.secrets[name], value, name);
  }
  assert.ok(!context.fake.calls.some(({ args }) => args.includes("--secrets")));
  for (const name of Object.keys(APP_SECRETS)) assert.ok(context.logs.some((line) => line.includes(name) && line.includes(fingerprint(APP_SECRETS[name]))));
  assertNoneOf(everythingShown(context), Object.values(APP_SECRETS).filter((value) => value.length > 8));
  assert.ok(staging.restarts.length === 1, "staging restarts to read the copied secrets");
});

test("--copy-app-secrets and --clear-app-secrets refuse production", async (t) => {
  const context = setup(t, { env: "prod" });
  await assert.rejects(context.go({ copyAppSecrets: true }), /--env test/);
  await assert.rejects(context.go({ clearAppSecrets: true }), /--env test/);
});

test("--clear-app-secrets writes unset over all four desk-app secrets and nothing else", async (t) => {
  const context = setup(t);
  const secrets = { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING, "desk-signing-key-previous": "6".repeat(64) };
  const staging = addStaging(context.cloud, { shown: shownFixture, secrets });
  await context.go({ clearAppSecrets: true });
  const document = staging.updates[0];
  const valued = document.properties.configuration.secrets.filter((secret) => "value" in secret);
  assert.deepEqual(valued, Object.keys(APP_SECRETS).map((name) => ({ name, value: "unset" })));
  assert.deepEqual(document.properties.template.containers[0].env, shownFixture.properties.template.containers[0].env);
  assert.equal(staging.secrets["desk-signing-key"], SIGNING);
});

test("the identity-checks identity gets Key Vault roles only on its env's secrets it uses, never the vault, and Reader on each env's app from that env's run, and its federated subject is the identity environment", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  addContainerApp(context.cloud, { name: "ouro-desk-hosted", shown: { ...shownFixture, id: "/apps/ouro-desk-hosted" }, secrets: {} });
  addContainerApp(context.cloud, { name: "ouro-desk-hosted-staging", shown: { ...shownFixture, id: "/apps/ouro-desk-hosted-staging" }, secrets: {} });
  await context.go();
  const checks = context.cloud.identities["id-ouro-identity-checks"];
  const roles = context.cloud.roles.filter(({ principalId }) => principalId === checks.principalId).map(({ role, scope }) => `${role} @ ${scope.split("/").at(-1)}`);
  // A test run touches only the staging app (review m2); a prod run gives Reader on production's app.
  // Gate finding 4: per secret, never the whole vault. Slot b isn't in this vault yet, so it gets its role on a later run.
  assert.deepEqual(roles.sort(), [
    "Key Vault Secrets Officer @ apple-siwa-active-test",
    "Key Vault Secrets User @ apple-siwa-key-a-test",
    "Key Vault Secrets User @ entra-client-secret-test",
    "Reader @ ouro-desk-hosted-staging",
  ]);
  const before = context.cloud.roles.length;
  await context.go();
  assert.equal(context.cloud.roles.length, before, "a second run grants nothing again");
  assert.deepEqual(checks.federated.map(({ subject, issuer, audiences }) => [subject, issuer, audiences]), [
    ["repo:ourostack@265728804/desk@1386529300:environment:identity", "https://token.actions.githubusercontent.com", "api://AzureADTokenExchange"],
  ]);
  const automation = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-identity-automation");
  assert.deepEqual(automation.federated.map(({ subject }) => subject), ["repo:ourostack@265728804/desk@1386529300:environment:identity"]);
  const sp = context.cloud.graph.sps.find(({ appId }) => appId === automation.appId);
  // IdentityProvider.ReadWrite.All for the Apple provider, and Application.Read.All for the gateway secret's expiry.
  assert.deepEqual(sp.appRoleAssignments, ["90db2b9a-d928-4d33-a4dd-8442ae3d41e4", "9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30"]);
  // Staging's gateway has its own identity, with roles only on the test secret and the test accounts storage (I2).
  assert.equal(context.cloud.identities["id-ouro-desk-hosted"], undefined);
  const gateway = context.cloud.identities["id-ouro-desk-hosted-staging"];
  const gatewayRoles = context.cloud.roles.filter(({ principalId }) => principalId === gateway.principalId).map(({ role, scope }) => `${role} @ ${scope.split("/").at(-1)}`);
  assert.deepEqual(gatewayRoles.sort(), ["Key Vault Secrets User @ entra-client-secret-test", "Storage Table Data Contributor @ stouroacctstest261e0b"]);
  assert.ok(!context.cloud.roles.some(({ scope }) => /entra-client-secret-prod|stouroaccounts261e0b|\/ouro-desk-hosted$/.test(scope)), "a test run grants nothing on production");
  // The GitHub environment deploys from main only.
  assert.deepEqual(context.cloud.gh.env.policy, { protected_branches: false, custom_branch_policies: true });
  assert.deepEqual(context.cloud.gh.env.branches, ["main"]);
  assert.equal(context.cloud.gh.variables.AZURE_CHECKS_CLIENT_ID, checks.clientId);
  assert.equal(context.cloud.gh.variables.OURO_AUTOMATION_CLIENT_ID_TEST, automation.appId);
});

// --- Seeding and invites ----------------------------------------------------------------------------------------

test("--seed-ari records the accountId and issues no invite", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go({ seedAri: true });
  const { ari } = context.readRecord();
  assert.ok(ari.accountId);
  assert.equal(ari.githubUserId, 16390116);
  assert.equal(ari.githubLogin, "arimendelow");
  const account = await context.store.getAccount(ari.accountId);
  assert.equal(account.deskAccess, true);
  assert.deepEqual(await context.store.getBinding(ari.accountId), { kind: "github", repo: "arimendelow/desk-rehearsal", author: { name: "Ari Mendelow", email: "16390116+arimendelow@users.noreply.github.com" } });
  assert.ok(!context.logs.some((line) => /invite/i.test(line)));
  // A second seed keeps the same account.
  await context.go({ seedAri: true });
  assert.equal(context.readRecord().ari.accountId, ari.accountId);
});

for (const refusedWrite of ["ensureTables", "putAccount", "putBinding"]) {
  for (const refusals of [1, 3, 21]) {
    test(`--seed-ari keeps one account ID when ${refusedWrite} is refused ${refusals} times`, async (t) => {
      const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
      const accountIds = [];
      const savedIds = new Set();
      const waits = [];
      let remaining = refusals;
      const store = new Proxy(context.store, {
        get(target, name) {
          const method = target[name];
          if (typeof method !== "function") return method;
          return async (...args) => {
            if (name === "putAccount") accountIds.push(args[0].accountId);
            if (name === refusedWrite && remaining-- > 0) throw new Error("HTTP 403 AuthorizationPermissionMismatch");
            const result = await method.apply(target, args);
            if (name === "putAccount") savedIds.add(args[0].accountId);
            return result;
          };
        },
      });
      const running = context.go({ seedAri: true }, { openStore: async () => store, sleep: async (ms) => waits.push(ms) });
      if (refusals === 21) {
        await assert.rejects(running, /HTTP 403 AuthorizationPermissionMismatch/);
        assert.equal(context.readRecord().ari?.accountId, undefined);
      } else {
        await running;
        const { accountId } = context.readRecord().ari;
        assert.deepEqual([...savedIds], [accountId]);
        assert.ok(accountIds.every((id) => id === accountId));
        assert.equal((await context.store.getAccount(accountId)).deskAccess, true);
        assert.equal((await context.store.getBinding(accountId)).repo, "arimendelow/desk-rehearsal");
      }
      assert.ok(new Set(accountIds).size <= 1);
      assert.ok(savedIds.size <= 1);
      assert.deepEqual(waits, Array(Math.min(refusals, 20)).fill(15_000));
      assert.match(context.logs.join("\n"), /Writing to the accounts store is refused.*retrying/);
    });
  }
}

test("--invite-ari in prod writes a 0600 file, passes no token in argv and logs none; in test it may print the link", async (t) => {
  const storage = { account: "stouroaccounts261e0b", id: "/subscriptions/s/resourceGroups/rg-ouro-identity/providers/Microsoft.Storage/storageAccounts/stouroaccounts261e0b", endpoint: "https://stouroaccounts261e0b.table.core.windows.net" };
  const prod = setup(t, { env: "prod", record: { storage, ari: { accountId: "acct-ari", githubUserId: 16390116, githubLogin: "arimendelow" } } });
  await prod.store.ensureTables();
  await prod.store.putAccount({ accountId: "acct-ari", displayName: "Ari Mendelow", deskAccess: true });
  await prod.go({ inviteAri: true, browserContext: "claude-second" });
  const file = join(prod.home, ".ouro", "invite-prod.url");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(prod.home, ".ouro")).mode & 0o777, 0o700);
  const link = readFileSync(file, "utf8").trim();
  const token = link.match(/^https:\/\/desk\.ouro\.bot\/invite\/([A-Za-z0-9_-]{43})$/)[1];
  const invite = await prod.store.getInvite(hashToken(token));
  assert.equal(invite.accountId, "acct-ari");
  assert.equal(invite.expiresAt, NOW + 24 * 3600 * 1000);
  assertNoneOf(everythingShown(prod), [token]);
  const opener = prod.fake.calls.find(({ cmd }) => cmd === "opener");
  assert.deepEqual(opener.args, ["--url-file", file, "--context", "claude-second"]);

  const test_ = setup(t, { record: { storage, ari: { accountId: "acct-ari-test", githubUserId: 16390116, githubLogin: "arimendelow" } } });
  await test_.store.ensureTables();
  await test_.store.putAccount({ accountId: "acct-ari-test", displayName: "Ari Mendelow", deskAccess: true });
  await test_.go({ inviteAri: true });
  const printed = test_.logs.join("\n").match(/https:\/\/ouro-desk-hosted-staging\.[^/]+\/invite\/([A-Za-z0-9_-]{43})/);
  assert.ok(printed);
  assert.equal((await test_.store.getInvite(hashToken(printed[1]))).expiresAt, NOW + 7 * 24 * 3600 * 1000);
});

test("--invite-ari refuses when no accountId is recorded", async (t) => {
  const context = setup(t);
  await assert.rejects(context.go({ inviteAri: true }), /--seed-ari/);
});

// --- Records and edge cases -------------------------------------------------------------------------------------

test("identity-<env>.json holds tenant id, subdomain, app ids, Services ID, Key IDs, user-flow id and Ari's accountId, and no value matching a secret fixture", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go({ seedAri: true });
  const record = context.readRecord();
  assert.equal(record.tenant.id, TEST_TENANT);
  assert.equal(record.tenant.subdomain, "ourobottest");
  assert.match(record.gatewayApp.appId, /^[0-9a-f-]{36}$/);
  assert.match(record.automationApp.appId, /^[0-9a-f-]{36}$/);
  assert.equal(record.apple.serviceId, "bot.ouro.identity.test");
  assert.deepEqual(record.apple.keyIds, { a: "KEYIDAAAAA", b: "KEYIDBBBBB" });
  // An external tenant names the provider with a GUID (spike Step 5).
  assert.match(record.apple.providerId, /^[0-9a-f-]{36}$/);
  assert.match(record.adminApp.appId, /^[0-9a-f-]{36}$/);
  assert.match(record.userFlow.id, /^[0-9a-f-]{36}$/);
  assert.ok(record.ari.accountId);
  assert.equal(record.storage.endpoint, "https://stouroacctstest261e0b.table.core.windows.net");
  assert.ok(record.gatewayIdentity.clientId && record.checksIdentity.clientId);
  const text = JSON.stringify(record);
  assertNoneOf(text, [APPLE_KEY, context.cloud.lastGatewaySecret, ...Object.values(context.cloud.keychain).map(({ password }) => password)]);
  // The user flow offers email and Apple, and the gateway app signs in through it.
  const flow = context.cloud.graph.flows[0];
  assert.deepEqual(flow.idps, ["EmailOtpSignup-OAUTH", record.apple.providerId]);
  assert.equal(flow.displayName, "Ouro sign-in (test)");
  assert.deepEqual(flow.apps, [record.gatewayApp.appId]);
  const app = context.cloud.graph.apps.find(({ appId }) => appId === record.gatewayApp.appId);
  assert.deepEqual(app.web.redirectUris, ["https://ouro-desk-hosted-staging.blueflower-44af4710.eastus2.azurecontainerapps.io/oauth/entra/callback"]);
  assert.equal(app.api.requestedAccessTokenVersion, 2);
  assert.deepEqual(context.cloud.graph.email, { state: "enabled", allowExternalIdToUseEmailOtp: "enabled" });
});

test("a tenant name already taken moves to the next candidate", async (t) => {
  const cloud = emptyCloud();
  cloud.ciam = {};
  cloud.taken.add("ourobottest");
  const context = setup(t, { cloud, record: { tenant: null } });
  await assert.rejects(context.go(), /being created/);
  const put = context.fake.calls.find(({ args }) => args[0] === "rest" && args.includes("put"));
  assert.match(put.args.join(" "), /ciamDirectories\/ouroidtest\?/);
  assert.deepEqual(JSON.parse(put.input).properties.createTenantProperties, { displayName: "Ouro (test)", countryCode: "US" });
});

test("a tenant creation that may have worked names the host it was sent to", async (t) => {
  const cloud = emptyCloud();
  cloud.ciam = {};
  const context = setup(t, { cloud, record: { tenant: null } });
  let puts = 0;
  const runner = async (cmd, args, options) => {
    if (cmd !== "az" || args[0] !== "rest" || !args.includes("put")) return context.fake.runner(cmd, args, options);
    puts += 1;
    const stderr = "ERROR: Service Unavailable";
    throw Object.assign(new Error(`az rest failed: ${stderr}`), { stderr });
  };
  await assert.rejects(context.go({}, { runner }), ({ message }) => /\nmanagement\.azure\.com didn't clearly answer\..*may or may not have been made/.test(message) && !message.includes("graph.microsoft.com"));
  assert.equal(puts, 1);
});

test("under outcome B the Apple step stops with the admin-center text instead of calling Graph", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()), record: { apple: { outcome: "B", developerId: "TEAMID1234", serviceId: "bot.ouro.identity.test", keyIds: { a: "KEYIDAAAAA" } } } });
  await assert.rejects(context.go(), /admin center/);
  assert.ok(!context.fake.calls.some(({ args }) => (args.includes("post") || args.includes("POST")) && args.some((arg) => arg.endsWith("identity/identityProviders"))));
  assert.ok(!context.fake.calls.some(({ args }) => args.includes("apple-siwa-key-a-test")));
  assert.match(context.logs.join("\n"), /All identity providers/);
});

test("Graph steps refuse to run against a tenant other than the record's", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.account.tenantId = "de8841c3-7799-4523-bbad-44f8a2426eaa";
  const context = setup(t, { cloud });
  await assert.rejects(context.go(), /az login --tenant c12edfb6/);
  assert.ok(!context.fake.calls.some(({ args }) => args[0] === "ad"));
});

// --- Signing keys (Task 3's checks, wired; review I4) -----------------------------------------------------------

test("--migrate client-key copies the read key byte-exactly through the YAML builder, after checking the gateway's logged fingerprint", async (t) => {
  const context = setup(t);
  const shown = todaysShown();
  const staging = addStaging(context.cloud, { shown, secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING } });
  await context.go({ migrate: "client-key" });
  const document = staging.updates[0];
  assert.deepEqual(document.properties.configuration.secrets.find(({ name }) => name === "desk-client-key"), { name: "desk-client-key", value: SIGNING });
  assert.deepEqual(document.properties.template.containers[0].env.find(({ name }) => name === "DESK_CLIENT_KEY"), { name: "DESK_CLIENT_KEY", secretRef: "desk-client-key" });
  for (const entry of shown.properties.template.containers[0].env) assert.ok(document.properties.template.containers[0].env.some(({ name }) => name === entry.name));
  assert.equal(staging.secrets["desk-client-key"], SIGNING);
  assert.ok(context.logs.some((line) => line.includes(fingerprint(SIGNING)) && /client-from DESK_CLIENT_KEY|confirmed/.test(line)));
  assert.ok(!context.fake.calls.some(({ cmd }) => cmd === "probe"), "with a logged line, no probe is needed");
  assertNoneOf(everythingShown(context), [SIGNING]);
});

test("--migrate client-key on today's image uses the probe before and after, and says the client key is unconfirmed", async (t) => {
  const context = setup(t);
  const staging = addStaging(context.cloud, { shown: todaysShown(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING }, logsLine: false });
  await context.go({ migrate: "client-key" });
  const probes = context.fake.calls.filter(({ cmd }) => cmd === "probe");
  assert.deepEqual(probes.map(({ args }) => args), [["status", "--name", "staging-legacy"], ["status", "--name", "staging-legacy"]]);
  const order = context.fake.calls.map(({ cmd, args }) => (cmd === "probe" ? "probe" : args.slice(0, 2).join(" "))).filter((step) => step === "probe" || step === "containerapp update");
  assert.deepEqual(order, ["probe", "containerapp update", "probe"]);
  assert.equal(staging.secrets["desk-client-key"], SIGNING);
  assert.match(context.logs.join("\n"), /unconfirmed/);
});

test("--migrate client-key stops without writing when the read key doesn't match the gateway's logged fingerprint, or a probe fails", async (t) => {
  const context = setup(t);
  const staging = addStaging(context.cloud, { shown: todaysShown(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING } });
  staging.secrets["desk-signing-key"] = "7".repeat(64);
  await assert.rejects(context.go({ migrate: "client-key" }), /nothing was written/);
  assert.equal(staging.updates.length, 0);

  const second = setup(t);
  const probed = addStaging(second.cloud, { shown: todaysShown(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING }, logsLine: false });
  second.cloud.probe = () => {
    throw new Error("probe refused: invalid_grant");
  };
  await assert.rejects(second.go({ migrate: "client-key" }));
  assert.equal(probed.updates.length, 0);
});

test("--migrate client-key fails when the read-back fingerprints differ", async (t) => {
  const context = setup(t);
  const staging = addStaging(context.cloud, { shown: todaysShown(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING } });
  const original = staging.onUpdate;
  staging.onUpdate = (app) => {
    app.secrets["desk-client-key"] = "8".repeat(64);
    original(app);
  };
  await assert.rejects(context.go({ migrate: "client-key" }), /reads back as/);
});

test("--migrate client-key after a migration only checks the copy and writes nothing", async (t) => {
  const context = setup(t);
  const shown = structuredClone(shownFixture);
  shown.properties.template.containers[0].env = shown.properties.template.containers[0].env.filter(({ name }) => !name.startsWith("DESK_SIGNING_KEY_PREVIOUS"));
  shown.properties.configuration.secrets = shown.properties.configuration.secrets.filter(({ name }) => name !== "desk-signing-key-previous");
  addStaging(context.cloud, { shown, secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await context.go({ migrate: "client-key" });
  assert.deepEqual(writes(context.fake), []);
  assert.match(context.logs.join("\n"), /already/);
});

test("--rotate signing-key writes the old key as previous and a new one through the builder, keeps the client key and the Key Vault reference, and confirms the new startup line", async (t) => {
  const context = setup(t);
  const shown = structuredClone(shownFixture);
  shown.properties.template.containers[0].env = shown.properties.template.containers[0].env.filter(({ name }) => !name.startsWith("DESK_SIGNING_KEY_PREVIOUS"));
  shown.properties.configuration.secrets = shown.properties.configuration.secrets.filter(({ name }) => name !== "desk-signing-key-previous");
  const staging = addStaging(context.cloud, { shown, secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await context.go({ rotate: "signing-key" });
  assert.equal(staging.updates.length, 1);
  assert.equal(staging.secrets["desk-signing-key-previous"], SIGNING);
  assert.match(staging.secrets["desk-signing-key"], /^[0-9a-f]{64}$/);
  assert.notEqual(staging.secrets["desk-signing-key"], SIGNING);
  assert.equal(staging.secrets["desk-client-key"], SIGNING);
  const env = staging.shown.properties.template.containers[0].env;
  assert.deepEqual(env.find(({ name }) => name === "DESK_SIGNING_KEY_PREVIOUS"), { name: "DESK_SIGNING_KEY_PREVIOUS", secretRef: "desk-signing-key-previous" });
  assert.equal(env.find(({ name }) => name === "DESK_SIGNING_KEY_PREVIOUS_UNTIL").value, new Date(NOW + (30 * 24 + 1) * 3600 * 1000).toISOString());
  assert.deepEqual(env.find(({ name }) => name === "DESK_CLIENT_KEY"), { name: "DESK_CLIENT_KEY", secretRef: "desk-client-key" });
  assert.ok(staging.shown.properties.configuration.secrets.find(({ name }) => name === "entra-client-secret").keyVaultUrl);
  assert.ok(context.fake.calls.some(({ args }) => args.slice(0, 3).join(" ") === "containerapp secret list"));
});

test("--rotate signing-key puts no key in stdout, stderr or argv", async (t) => {
  const context = setup(t);
  const shown = structuredClone(shownFixture);
  shown.properties.template.containers[0].env = shown.properties.template.containers[0].env.filter(({ name }) => !name.startsWith("DESK_SIGNING_KEY_PREVIOUS"));
  shown.properties.configuration.secrets = shown.properties.configuration.secrets.filter(({ name }) => name !== "desk-signing-key-previous");
  const staging = addStaging(context.cloud, { shown, secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await context.go({ rotate: "signing-key" });
  const newKey = staging.secrets["desk-signing-key"];
  const text = everythingShown(context);
  assertNoneOf(text, [SIGNING, newKey]);
  // Only fingerprints, which the log does carry.
  assert.ok(text.includes(fingerprint(SIGNING)) && text.includes(fingerprint(newKey)));
  // And stdin carried keys only inside the 0600 document az reads, never as an argument.
  for (const { args } of context.fake.calls) for (const arg of args) assert.ok(!/[0-9a-f]{64}/.test(arg), arg);
});

test("--rotate signing-key is refused in production, without an explicit client key, and when the logged key differs", async (t) => {
  const prod = setup(t, { env: "prod" });
  await assert.rejects(prod.go({ rotate: "signing-key" }), /--env test/);

  const noClient = setup(t);
  addStaging(noClient.cloud, { shown: todaysShown(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING } });
  await assert.rejects(noClient.go({ rotate: "signing-key" }), /DESK_CLIENT_KEY is not set/);

  const mismatch = setup(t);
  const shown = structuredClone(shownFixture);
  shown.properties.template.containers[0].env = shown.properties.template.containers[0].env.filter(({ name }) => !name.startsWith("DESK_SIGNING_KEY_PREVIOUS"));
  shown.properties.configuration.secrets = shown.properties.configuration.secrets.filter(({ name }) => name !== "desk-signing-key-previous");
  const staging = addStaging(mismatch.cloud, { shown, secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  staging.secrets["desk-signing-key"] = "9".repeat(64);
  await assert.rejects(mismatch.go({ rotate: "signing-key" }), /nothing was written/);
  assert.equal(staging.updates.length, 0);
});

test("every subcommand's errors and logs hold no secret fixture", async (t) => {
  const secrets = [SIGNING, APPLE_KEY, ...Object.values(APP_SECRETS).filter((value) => value.length > 8)];
  const context = setup(t);
  addStaging(context.cloud, { shown: todaysShown(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING } });
  for (const flags of [{ migrate: "client-key", dryRun: true }, { copyAppSecrets: true, dryRun: true }, { clearAppSecrets: true, dryRun: true }, { rotate: "signing-key", dryRun: true }]) {
    try {
      await context.go(flags);
    } catch (error) {
      context.logs.push(error.message);
    }
  }
  assertNoneOf(everythingShown(context), secrets);
  assert.deepEqual(writes(context.fake), []);
});

test("the command line takes the plan's flags", () => {
  assert.deepEqual(parseFlags(["--env", "test", "--dry-run", "--apple-key-file", "/k.p8", "--apple-key-slot", "a", "--keep-file"]), {
    env: "test",
    flags: { dryRun: true, appleKeyFile: "/k.p8", appleKeySlot: "a", keepFile: true, seedAri: false, inviteAri: false, copyAppSecrets: false, clearAppSecrets: false, migrate: undefined, rotate: undefined, browserContext: undefined, appleKeyId: undefined, emergency: false },
  });
  assert.equal(parseFlags(["--env", "prod", "--migrate", "client-key"]).flags.migrate, "client-key");
  assert.throws(() => parseFlags(["--env", "test", "--migrate", "signing-key"]), /--migrate client-key/);
  assert.throws(() => parseFlags(["--env", "test", "--rotate", "client-key"]), /--rotate signing-key/);
  assert.throws(() => parseFlags(["--env", "test", "--apple-key-file", "/k.p8"]), /--apple-key-slot/);
  assert.throws(() => parseFlags(["--env", "staging"]), /test or prod/);
});

// --- Review fix round 1 -----------------------------------------------------------------------------------------

const KV_REF_SHOWN = () => {
  const shown = structuredClone(shownFixture);
  shown.properties.template.containers[0].env = shown.properties.template.containers[0].env.filter(({ name }) => !name.startsWith("DESK_SIGNING_KEY_PREVIOUS"));
  shown.properties.configuration.secrets = shown.properties.configuration.secrets.filter(({ name }) => name !== "desk-signing-key-previous");
  return shown;
};

test("I1: every app write is checked afterwards, and fails when az turned a Key Vault reference into a value (rotation, migration, copy, clear)", async (t) => {
  const cases = [
    ["rotate", { rotate: "signing-key" }, () => KV_REF_SHOWN(), { "desk-client-key": SIGNING }],
    ["migrate", { migrate: "client-key" }, () => {
      const shown = todaysShown();
      shown.properties.configuration.secrets.push(structuredClone(shownFixture.properties.configuration.secrets.find(({ name }) => name === "entra-client-secret")));
      return shown;
    }, {}],
    ["clear", { clearAppSecrets: true }, () => KV_REF_SHOWN(), { "desk-client-key": SIGNING }],
  ];
  for (const [label, flags, makeShown, extra] of cases) {
    const context = setup(t);
    context.cloud.resolveRefs = true;
    addStaging(context.cloud, { shown: makeShown(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, ...extra } });
    await assert.rejects(context.go(flags), /entra-client-secret is no longer a Key Vault reference/, label);
  }
  const copy = setup(t);
  copy.cloud.resolveRefs = true;
  addContainerApp(copy.cloud, { name: "ouro-desk-hosted", shown: { ...shownFixture, name: "ouro-desk-hosted" }, secrets: APP_SECRETS });
  addStaging(copy.cloud, { shown: KV_REF_SHOWN(), secrets: { "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await assert.rejects(copy.go({ copyAppSecrets: true }), /no longer a Key Vault reference/);
});

test("C1: a write that loses an identity fails its check", async (t) => {
  const context = setup(t);
  context.cloud.dropIdentitiesOnUpdate = true;
  addStaging(context.cloud, { shown: KV_REF_SHOWN(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await assert.rejects(context.go({ clearAppSecrets: true }), /is no longer attached/);
});

test("I3: the operator gets Key Vault Secrets Officer before any vault read, from the token's oid, and the run waits out propagation", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.propagation = 2;
  const context = setup(t, { cloud });
  await context.go();
  const grant = context.fake.calls.findIndex(({ args }) => args.slice(0, 3).join(" ") === "role assignment create" && args.includes(OPERATOR));
  const firstVaultRead = context.fake.calls.findIndex(({ args }) => args[0] === "keyvault" && args[1] === "secret");
  assert.ok(grant !== -1 && grant < firstVaultRead);
  assert.deepEqual(cloud.roles.filter(({ principalId }) => principalId === OPERATOR).map(({ role, scope, principalType }) => [role, scope, principalType]), [["Key Vault Secrets Officer", VAULT_ID, "User"]]);
  assert.match(context.logs.join("\n"), /retrying/);
  assertNoneOf(everythingShown(context), [OPERATOR_TOKEN]);
});

test("I3: --seed-ari grants the operator Storage Table Data Contributor on that env's accounts storage before seeding, and retries while it propagates", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.storeRbac = true;
  cloud.storePropagation = 2;
  const context = setup(t, { cloud });
  await context.go({ seedAri: true });
  const storageRole = cloud.roles.find(({ principalId, role }) => principalId === OPERATOR && role === "Storage Table Data Contributor");
  assert.match(storageRole.scope, /storageAccounts\/stouroacctstest261e0b$/);
  assert.equal(storageRole.principalType, "User");
  assert.ok(context.readRecord().ari.accountId);
});

test("I3: --invite-ari also uses the operator's storage role", async (t) => {
  const cloud = emptyCloud();
  cloud.storeRbac = true;
  const storage = { account: "stouroacctstest261e0b", id: "/subscriptions/s/resourceGroups/rg-ouro-identity/providers/Microsoft.Storage/storageAccounts/stouroacctstest261e0b", endpoint: "https://stouroacctstest261e0b.table.core.windows.net" };
  const context = setup(t, { cloud, record: { storage, ari: { accountId: "acct-ari-test", githubUserId: 16390116, githubLogin: "arimendelow" } } });
  cloud.roles.push({ principalId: OPERATOR, role: "Storage Table Data Contributor", scope: storage.id });
  await context.store.ensureTables();
  await context.store.putAccount({ accountId: "acct-ari-test", displayName: "Ari Mendelow", deskAccess: true });
  await context.go({ inviteAri: true });
  assert.match(context.logs.join("\n"), /\/invite\//);
});

test("I4: a first run and a dry run work before the GitHub environment exists, and list its variables only once it does", async (t) => {
  const dry = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await dry.go({ dryRun: true });
  assert.ok(!dry.fake.calls.some(({ cmd, args }) => cmd === "gh" && args[0] === "variable" && args[1] === "list"));
  const real = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await real.go();
  assert.ok(real.cloud.gh.env);
});

test("I5: a create that Graph doesn't show yet is waited for, never created twice", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.graphLag = 3;
  const context = setup(t, { cloud });
  await context.go();
  assert.equal(cloud.graph.apps.filter(({ displayName }) => displayName === "ouro-desk-hosted").length, 1);
  assert.equal(cloud.graph.apps.filter(({ displayName }) => displayName === "ouro-identity-automation").length, 1);
  assert.equal(cloud.graph.flows.length, 1);
  assert.equal(cloud.graph.sps.length, 3);

  const stuck = withAppleKeyInVault(emptyCloud());
  stuck.graphLag = 1000;
  const second = setup(t, { cloud: stuck });
  await assert.rejects(second.go(), /Graph doesn't show it yet/);
  assert.equal(stuck.graph.apps.length, 1);
});

test("I5: two app registrations with the gateway's name stop the run instead of picking one", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  context.cloud.graph.apps.push({ ...structuredClone(context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted")), appId: "dup", id: "dup" });
  await assert.rejects(context.go(), /2 app registrations named ouro-desk-hosted/);
});

test("M1: the Apple provider is created with slot b when slot a is tagged revoked", async (t) => {
  const cloud = emptyCloud();
  const keyB = APPLE_KEY.replace("APPLEKEY", "BPPLEKEY");
  cloud.vault.secrets["apple-siwa-key-a-test"] = { value: APPLE_KEY, tags: { revoked: "2026-10-30" } };
  cloud.vault.secrets["apple-siwa-key-b-test"] = { value: keyB, tags: { "key-id": "KEYIDBBBBB", fingerprint: fingerprint(keyB) } };
  const context = setup(t, { cloud });
  await context.go();
  const provider = cloud.graph.providers[0];
  assert.equal(provider.keyId, "KEYIDBBBBB");
  // Graph takes the key's Base64 body only (spike Step 5).
  assert.equal(provider.certificateData, keyB.split("\n")[1]);
});

test("M2: --seed-ari leaves an existing account as it is, access off and binding included", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go({ seedAri: true });
  const { accountId } = context.readRecord().ari;
  await context.store.putAccount({ accountId, displayName: "Ari Mendelow", deskAccess: false });
  await context.store.putBinding(accountId, { kind: "github", repo: "arimendelow/other", author: { name: "Ari", email: "a@example.com" } });
  await context.go({ seedAri: true });
  assert.equal((await context.store.getAccount(accountId)).deskAccess, false);
  assert.equal((await context.store.getBinding(accountId)).repo, "arimendelow/other");
});

test("M7: a dry run leaves identity-<env>.json untouched", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  const before = readFileSync(join(context.recordDir, "identity-test.json"), "utf8");
  await context.go({ dryRun: true });
  assert.equal(readFileSync(join(context.recordDir, "identity-test.json"), "utf8"), before);
});

test("M8: an import whose revoked tag survives the write fails and keeps the file", async (t) => {
  const cloud = emptyCloud();
  cloud.keepTagsOnSet = true;
  cloud.vault.secrets["apple-siwa-key-a-test"] = { value: "old", tags: { revoked: "2026-10-30" } };
  const context = setup(t, { cloud });
  const file = appleFile(context.dir);
  await assert.rejects(context.go({ appleKeyFile: file, appleKeySlot: "a" }), /still carries a revoked tag/);
  assert.ok(existsSync(file));
});

test("M9: --copy-app-secrets refuses a production secret that is still unset, and writes nothing", async (t) => {
  const context = setup(t);
  addContainerApp(context.cloud, { name: "ouro-desk-hosted", shown: { ...shownFixture, name: "ouro-desk-hosted" }, secrets: { ...APP_SECRETS, "desk-app-key": "unset" } });
  const staging = addStaging(context.cloud, { shown: shownFixture, secrets: { "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await assert.rejects(context.go({ copyAppSecrets: true }), /desk-app-key is not set/);
  assert.equal(staging.updates.length, 0);
});

const reconciledState = () => ({
  tenant: { id: TEST_TENANT, name: "ourobottest" },
  graph: true,
  storage: { account: "stouroacctstest261e0b", id: "/st", endpoint: "https://x", sharedKey: false, tls: "TLS1_2" },
  vaultId: VAULT_ID,
  vaultSecrets: ["entra-client-secret-test"],
  gatewayApp: { appId: "g", redirects: [], tokenVersion: 2, passwords: 1, servicePrincipalId: "sp" },
});

test("M10: the gateway secret is made again when either Key Vault or the app lacks it", () => {
  const names = (state) => plan({ env: "test", state }).map(({ name }) => name);
  assert.ok(!names(reconciledState()).includes("gateway client secret"));
  assert.ok(names({ ...reconciledState(), vaultSecrets: [] }).includes("gateway client secret"));
  assert.ok(names({ ...reconciledState(), gatewayApp: { ...reconciledState().gatewayApp, passwords: 0 } }).includes("gateway client secret"));
});

test("M13: storage that allows shared keys or old TLS is corrected", () => {
  const names = (storage) => plan({ env: "test", state: { ...reconciledState(), storage: { ...reconciledState().storage, ...storage } } }).map(({ name }) => name);
  assert.ok(!names({}).includes("storage account settings"));
  assert.ok(names({ sharedKey: true }).includes("storage account settings"));
  assert.ok(names({ tls: "TLS1_0" }).includes("storage account settings"));
});

test("M14: an existing user flow without Apple gets the Apple provider linked", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.graph.providers.push({ id: "18fc0b27-71d7-4192-9fd0-03735a28864e", "@odata.type": APPLE_TYPE });
  cloud.graph.flows.push({ id: "flow-1", displayName: "Ouro sign-in (test)", idps: ["EmailOtpSignup-OAUTH"], apps: [] });
  const context = setup(t, { cloud });
  await context.go();
  assert.deepEqual(cloud.graph.flows[0].idps, ["EmailOtpSignup-OAUTH", "18fc0b27-71d7-4192-9fd0-03735a28864e"]);
});

test("m1: a gateway secret that Key Vault refuses is removed from the app again", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  const context = setup(t, { cloud });
  const runner = context.fake.runner;
  const failing = async (cmd, args, options) => {
    if (args.includes("entra-client-secret-test") && args[2] === "set") throw Object.assign(new Error("az keyvault secret set failed"), { stderr: "ERROR: BadRequest" });
    return runner(cmd, args, options);
  };
  await assert.rejects(context.go({}, { runner: failing }));
  const app = cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.deepEqual(app.passwordCredentials, []);
});

for (const [failure, untagged] of [
  ["Connection aborted", false],
  ["ERROR: Forbidden\nRemoteDisconnected: Remote end closed connection without response", false],
  ["ERROR: HTTP 403 (Forbidden)\nConnection broken: IncompleteRead(0 bytes read, 250 more expected)", false],
  ["Connection aborted", true],
]) {
  test(`a lost vault reply keeps the saved credential on rerun (${untagged ? "untagged" : failure.split("\n")[0]})`, async (t) => {
    const cloud = withAppleKeyInVault(emptyCloud());
    const context = setup(t, { cloud });
    let writes = 0;
    const runner = async (cmd, args, options) => {
      if (untagged && isCall(args, "ad app credential list") && args.some((arg) => arg.includes("desk-gateway-test-"))) return { stdout: "" };
      if (isCall(args, "ad app create") && args.includes("ouro-desk-hosted")) {
        const result = await context.fake.runner(cmd, args, options);
        cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted").passwordCredentials.push({ keyId: "older", secretText: "older-secret" });
        return result;
      }
      if (args.includes("entra-client-secret-test") && args[2] === "set") {
        if (++writes === 1) await context.fake.runner(cmd, args, options);
        throw Object.assign(new Error("az keyvault secret set failed"), { stderr: writes === 1 ? failure : "ERROR: BadRequest" });
      }
      return context.fake.runner(cmd, args, options);
    };
    await assert.rejects(context.go({}, { runner }), (error) => {
      assert.match(error.message, /credential is kept/);
      assert.match(error.message, untagged ? /untagged.*cannot identify.*az ad app credential list/ : /key-id.*--query tags/);
      return true;
    });
    const app = cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
    await context.go({}, { runner });
    assert.equal(writes, 1);
    assert.equal(app.passwordCredentials.length, 2);
    assert.ok(app.passwordCredentials.some(({ secretText }) => secretText === cloud.vault.secrets["entra-client-secret-test"].value));
  });
}

test("a refusal with a numeric length limit does not leave a useless credential", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  const context = setup(t, { cloud });
  const runner = async (cmd, args, options) => {
    if (args.includes("entra-client-secret-test") && args[2] === "set") {
      throw Object.assign(new Error("az keyvault secret set failed"), { stderr: "ERROR: HTTP/1.1 400 Bad Request\nThe limit is 512 characters." });
    }
    return context.fake.runner(cmd, args, options);
  };
  await assert.rejects(context.go({}, { runner }), /Key Vault refused/);
  const app = cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.deepEqual(app.passwordCredentials, []);
});

test("a vault error mentioning a refusal and a lost connection keeps the credential", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  const runner = async (cmd, args, options) => {
    if (args.includes("entra-client-secret-test") && args[2] === "set") {
      await context.fake.runner(cmd, args, options);
      throw Object.assign(new Error("Connection reset"), { stderr: "ERROR: Forbidden\nConnection reset" });
    }
    return context.fake.runner(cmd, args, options);
  };
  await assert.rejects(context.go({}, { runner }), /credential is kept/);
  const app = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.ok(app.passwordCredentials.some(({ secretText }) => secretText === context.cloud.vault.secrets["entra-client-secret-test"].value));
});

test("a vault write that lands before a socket hang up keeps its credential", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  const runner = async (cmd, args, options) => {
    if (args.includes("entra-client-secret-test") && args[2] === "set") {
      await context.fake.runner(cmd, args, options);
      throw Object.assign(new Error("socket hang up"), { stderr: "ERROR: BadRequest" });
    }
    return context.fake.runner(cmd, args, options);
  };
  await assert.rejects(context.go({}, { runner }), /credential is kept/);
  const app = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.ok(app.passwordCredentials.some(({ secretText }) => secretText === context.cloud.vault.secrets["entra-client-secret-test"].value));
});

test("a service error that mentions Forbidden cannot repeat a vault write or leak its input", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  let sets = 0;
  const runner = async (cmd, args, options) => {
    if (args.includes("entra-client-secret-test") && args[2] === "set") {
      sets += 1;
      if (sets === 1) {
        await context.fake.runner(cmd, args, options);
        throw Object.assign(new Error(`HTTP 503 ${options.input}`), { stderr: `ERROR: (ServiceUnavailable) Forbidden ${options.input}` });
      }
      throw Object.assign(new Error("Forbidden"), { stderr: "ERROR: Forbidden" });
    }
    return context.fake.runner(cmd, args, options);
  };
  await assert.rejects(context.go({}, { runner }), (error) => {
    assert.match(error.message, /credential is kept.*az keyvault secret show.*--query tags/);
    assertNoneOf(`${error.message}\n${error.stderr}\n${everythingShown(context)}`, [context.cloud.lastGatewaySecret]);
    return true;
  });
  const app = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.equal(sets, 1);
  assert.ok(app.passwordCredentials.some(({ secretText }) => secretText === context.cloud.vault.secrets["entra-client-secret-test"].value));
  await context.go();
  assert.ok(app.passwordCredentials.some(({ secretText }) => secretText === context.cloud.vault.secrets["entra-client-secret-test"].value));
});

test("a genuine vault role propagation refusal still waits before writing", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  let attempts = 0;
  const runner = async (cmd, args, options) => {
    if (args.includes("entra-client-secret-test") && args[2] === "set") {
      const stderr = ["ERROR: HTTP 403 (Forbidden)", "ERROR: HTTP/1.1 403 Forbidden", "ERROR: (Forbidden) Role assignment is not in effect. Status: 403 (Forbidden)"][attempts++];
      if (stderr) throw Object.assign(new Error("Authorization failed"), { stderr });
    }
    return context.fake.runner(cmd, args, options);
  };
  await context.go({}, { runner });
  assert.equal(attempts, 4);
  assert.equal(context.cloud.vault.secrets["entra-client-secret-test"].value, context.cloud.lastGatewaySecret);
});

test("a refused vault write never deletes another run's credential", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  let inserted = false;
  const runner = async (cmd, args, options) => {
    if (args.includes("entra-client-secret-test") && args[2] === "set") {
      if (!inserted) {
        const app = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
        app.passwordCredentials.push({ keyId: "other-run", secretText: "other-run-secret" });
        context.cloud.vault.secrets["entra-client-secret-test"] = { value: "other-run-secret", tags: { "key-id": "other-run" } };
        inserted = true;
      }
      throw Object.assign(new Error("Forbidden"), { stderr: "ERROR: Forbidden" });
    }
    return context.fake.runner(cmd, args, options);
  };
  await assert.rejects(context.go({}, { runner }), /Forbidden/);
  const app = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.deepEqual(app.passwordCredentials.map(({ keyId }) => keyId), ["other-run"]);
  assert.equal(context.cloud.vault.secrets["entra-client-secret-test"].value, app.passwordCredentials[0].secretText);
});

for (const [command, check] of [["ad app create", "az ad app list --display-name"], ["ad sp create", "az ad sp show --id"], ["ad app credential reset", "az ad app credential list --id"]]) {
  test(`an uncertain ${command} warns before another run`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    const runner = async (cmd, args, options) => {
      if (args.slice(0, command.split(" ").length).join(" ") === command) {
        await context.fake.runner(cmd, args, options);
        throw Object.assign(new Error("Connection aborted"), { stderr: "Connection aborted" });
      }
      return context.fake.runner(cmd, args, options);
    };
    await assert.rejects(context.go({}, { runner }), (error) => {
      assert.match(error.message, /may have been created.*Check before running this again/s);
      assert.ok(error.message.includes(check));
      return true;
    });
  });

  test(`an uncertain ${command} is not called a refusal when the error also mentions Bad Request`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    const runner = async (cmd, args, options) => {
      if (args.slice(0, command.split(" ").length).join(" ") === command) {
        await context.fake.runner(cmd, args, options);
        throw Object.assign(new Error("Connection reset"), { stderr: "ERROR: Bad Request\nConnection reset" });
      }
      return context.fake.runner(cmd, args, options);
    };
    await assert.rejects(context.go({}, { runner }), /may have been created.*Check before running this again/s);
  });

  test(`a socket hang up during ${command} warns even if stderr mentions a refusal`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    const runner = async (cmd, args, options) => {
      if (args.slice(0, command.split(" ").length).join(" ") === command) {
        await context.fake.runner(cmd, args, options);
        throw Object.assign(new Error("socket hang up"), { stderr: "ERROR: Bad Request" });
      }
      return context.fake.runner(cmd, args, options);
    };
    await assert.rejects(context.go({}, { runner }), /may have been created.*Check before running this again/s);
  });

  test(`a clear ${command} refusal keeps its reason without an uncertainty warning`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    const runner = async (cmd, args, options) => {
      if (args.slice(0, command.split(" ").length).join(" ") === command) {
        throw Object.assign(new Error(`az ${command} failed: ERROR: Bad Request`), { stderr: "ERROR: Bad Request" });
      }
      return context.fake.runner(cmd, args, options);
    };
    await assert.rejects(context.go({}, { runner }), (error) => {
      assert.match(error.message, /Bad Request/);
      assert.doesNotMatch(error.message, /may have been created/);
      return true;
    });
  });
}

test("m3: one action at a time, and seeding still runs when the Apple step stops", async (t) => {
  assert.throws(() => parseFlags(["--env", "test", "--seed-ari", "--invite-ari"]), /one action at a time/);
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()), record: { apple: { outcome: "B", serviceId: "bot.ouro.identity.test", keyIds: {} } } });
  await assert.rejects(context.go({ seedAri: true }), /admin center/);
  assert.ok(context.readRecord().ari.accountId);
});

test("m4: the default runner's error names the command's first words and stderr, never later arguments or stdin", async () => {
  const error = await defaultRunner(process.execPath, ["-e", "process.stdin.resume(); process.stderr.write('ERROR: refused\\n'); process.exit(3)", "--", "SECRET-ARGUMENT"], { input: "SECRET-INPUT" }).catch((caught) => caught);
  assert.match(error.message, /failed: ERROR: refused/);
  assert.ok(!error.message.includes("SECRET-ARGUMENT") && !error.message.includes("SECRET-INPUT"));
  assert.equal((await defaultRunner(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "piped" })).stdout, "piped");
  // #2922: az reads `@/dev/stdin` and `--file /dev/stdin` by path, which works only when stdin is a pipe, not the
  // socket Node hands a child (on Linux the open fails and az sent the literal "@/dev/stdin" to Graph).
  const byPath = "const fs = require('node:fs'); let text = ''; fs.createReadStream('/dev/stdin', 'utf8').on('data', (chunk) => (text += chunk)).on('end', () => process.stdout.write(`${fs.fstatSync(0).isFIFO()} ${text}`))";
  assert.equal((await defaultRunner(process.execPath, ["-e", byPath], { input: "{\"keyId\":\"K\"}" })).stdout, 'true {"keyId":"K"}');
  // Arguments stay arguments: shell text in one is passed through, never run.
  assert.equal((await defaultRunner(process.execPath, ["-e", "process.stdout.write(process.argv[1])", "$(echo no); `echo no` 'q\" *"])).stdout, "$(echo no); `echo no` 'q\" *");
});

// --- Fix round 2 ------------------------------------------------------------------------------------------------

const PROD_PULL_ID = "/subscriptions/261e0bf1-934d-41ab-9295-229b0d254418/resourceGroups/rg-ouro-work-substrate/providers/Microsoft.ManagedIdentity/userAssignedIdentities/ouro-prod-services-mi";

test("N-I1: a test-env run never names production's pull identity, and a staging write refuses an app that holds it", async (t) => {
  const { go, fake, logs } = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  addStaging(fake.cloud, { shown: KV_REF_SHOWN(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await go();
  await go({ clearAppSecrets: true });
  assert.ok(!everythingShown({ logs, fake }).includes("ouro-prod-services-mi"));
  const held = setup(t);
  const shown = KV_REF_SHOWN();
  shown.identity.userAssignedIdentities[PROD_PULL_ID] = {};
  addStaging(held.cloud, { shown, secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  await assert.rejects(held.go({ clearAppSecrets: true }), /must not hold identity ouro-prod-services-mi/);
  assert.equal(held.cloud.containerApps["ouro-desk-hosted-staging"].updates.length, 0);
  // The check after a write refuses it too, should a write ever bring it back.
  const after = setup(t);
  addStaging(after.cloud, { shown: KV_REF_SHOWN(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  const app = after.cloud.containerApps["ouro-desk-hosted-staging"];
  const onUpdate = app.onUpdate;
  app.onUpdate = (updated) => {
    onUpdate(updated);
    updated.shown.properties.configuration.registries[0].identity = PROD_PULL_ID;
  };
  await assert.rejects(after.go({ clearAppSecrets: true }), /must not hold identity ouro-prod-services-mi after the write/);
});

test("N-m1: when listSecrets returns a Key Vault reference without a value, az's KeyError becomes a clear message and the app is unchanged", async (t) => {
  const { go, fake } = setup(t);
  fake.cloud.refsWithoutValue = true;
  addStaging(fake.cloud, { shown: KV_REF_SHOWN(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING } });
  const before = structuredClone(fake.cloud.containerApps["ouro-desk-hosted-staging"].shown);
  await assert.rejects(go({ clearAppSecrets: true }), (error) => {
    assert.match(error.message, /listSecrets returned a Key Vault reference without a value/);
    // updateApp sends nothing to the app before the update, so the message says exactly that and no more.
    assert.match(error.message, /az stops there before sending the update, so none of this update's changes reached the app\. Nothing else was sent to the app before it in this step\./);
    assert.ok(!/the app is unchanged/.test(error.message));
    assert.ok(!error.message.includes("Traceback"));
    return true;
  });
  assert.deepEqual(fake.cloud.containerApps["ouro-desk-hosted-staging"].shown, before);
  assert.deepEqual(fake.cloud.containerApps["ouro-desk-hosted-staging"].restarts, []);
});

// --- Task 7: the checks' Graph access, the Apple renewal record ---------------------------------------------------

test("Task 7: an automation app holding only IdentityProvider.ReadWrite.All gains Application.Read.All through an appRoleAssignment, and a rerun writes nothing", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  addContainerApp(context.cloud, { name: "ouro-desk-hosted-staging", shown: { ...shownFixture, id: "/apps/ouro-desk-hosted-staging" }, secrets: {} });
  await context.go();
  // Rewind the automation app to Task 2's grant: IdentityProvider.ReadWrite.All only.
  const automation = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-identity-automation");
  const sp = context.cloud.graph.sps.find(({ appId }) => appId === automation.appId);
  automation.requiredResourceAccess = [{ resourceAppId: "00000003-0000-0000-c000-000000000000", resourceAccess: [{ id: "90db2b9a-d928-4d33-a4dd-8442ae3d41e4", type: "Role" }] }];
  sp.appRoleAssignments = ["90db2b9a-d928-4d33-a4dd-8442ae3d41e4"];
  context.fake.calls.length = 0;
  await context.go();
  const written = writes(context.fake).map(({ args, input }) => `${args.join(" ")}${input ? ` ${input}` : ""}`);
  assert.deepEqual(written, [
    `ad app permission add --id ${automation.appId} --api 00000003-0000-0000-c000-000000000000 --api-permissions 9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30=Role`,
    `rest --method post --url https://graph.microsoft.com/v1.0/servicePrincipals/${sp.id}/appRoleAssignments --headers Content-Type=application/json --body @/dev/stdin ${JSON.stringify({ principalId: sp.id, resourceId: GRAPH_SP_ID, appRoleId: "9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30" })}`,
  ]);
  assert.ok(sp.appRoleAssignments.includes("9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30"));
  context.fake.calls.length = 0;
  await context.go();
  assert.deepEqual(writes(context.fake), []);
});

test("Task 7: a requested role that was never granted is granted without being requested twice", () => {
  const steps = plan({
    env: "test",
    state: {
      tenant: { id: TEST_TENANT, name: "ourobottest" },
      graphSp: { id: GRAPH_SP_ID, roles: GRAPH_ROLES },
      automationApp: {
        appId: "app-1",
        servicePrincipalId: "sp-1",
        subjects: ["repo:ourostack@265728804/desk@1386529300:environment:identity"],
        appRoles: ["90db2b9a-d928-4d33-a4dd-8442ae3d41e4"],
        access: [{ resourceAppId: "00000003-0000-0000-c000-000000000000", resourceAccess: [{ id: "90db2b9a-d928-4d33-a4dd-8442ae3d41e4", type: "Role" }, { id: "9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30", type: "Role" }] }],
      },
    },
  });
  const step = steps.find(({ name }) => name.startsWith("automation app "));
  assert.equal(step.name, "automation app Application.Read.All");
  assert.deepEqual(step.calls.map(({ args }) => args.slice(0, 4).join(" ")), ["rest --method post --url"]);
  assert.deepEqual(JSON.parse(step.calls[0].input), { principalId: "sp-1", resourceId: GRAPH_SP_ID, appRoleId: "9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30" });
});

test("Task 7: creating the Apple provider records the live slot and apple-renewed-at, after the POST", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const marker = context.cloud.vault.secrets["apple-siwa-active-test"];
  assert.equal(marker.value, "a");
  assert.equal(marker.tags["apple-renewed-at"], new Date(NOW).toISOString());
  const post = context.fake.calls.findIndex(({ cmd, args }) => cmd === "fetch" && args.join(" ") === "POST https://graph.microsoft.com/v1.0/identity/identityProviders");
  const set = context.fake.calls.findIndex(({ args }) => args.includes("apple-siwa-active-test") && args.includes("set"));
  assert.ok(post !== -1 && set > post);
});

// --- Task 7 fix round 1 -------------------------------------------------------------------------------------------

test("C1: an Apple key import tags the secret with the Key ID from the file name and the key's fingerprint, and records the Key ID", async (t) => {
  const context = setup(t, { record: { apple: { outcome: "A", developerId: "TEAMID1234", serviceId: "bot.ouro.identity.test", appId: "bot.ouro.identity.testapp", keyIds: { a: null, b: "KEYIDBBBBB" } } } });
  await context.go({ appleKeyFile: appleFile(context.dir, "KEYIDNEWAA"), appleKeySlot: "a" });
  const tags = context.cloud.vault.secrets["apple-siwa-key-a-test"].tags;
  assert.equal(tags["key-id"], "KEYIDNEWAA");
  assert.equal(tags.fingerprint, fingerprint(APPLE_KEY));
  assert.ok(tags["imported-at"]);
  assert.equal(context.readRecord().apple.keyIds.a, "KEYIDNEWAA");
  assert.match(context.logs.join("\n"), /apple\.keyIds\.a .*KEYIDNEWAA.*commit/);
});

test("C1: an import whose Key ID can't be read, disagrees with --apple-key-id, or is already the other slot's is refused before any write", async (t) => {
  const unnamed = setup(t);
  const file = join(unnamed.dir, "key.p8");
  writeFileSync(file, APPLE_KEY, { mode: 0o600 });
  await assert.rejects(unnamed.go({ appleKeyFile: file, appleKeySlot: "a" }), /--apple-key-id/);
  const named = setup(t);
  await named.go({ appleKeyFile: file, appleKeySlot: "a", appleKeyId: "KEYIDGIVEN" });
  assert.equal(named.cloud.vault.secrets["apple-siwa-key-a-test"].tags["key-id"], "KEYIDGIVEN");
  const disagree = setup(t);
  await assert.rejects(disagree.go({ appleKeyFile: appleFile(disagree.dir, "KEYIDAAAAA"), appleKeySlot: "a", appleKeyId: "KEYIDOTHER" }), /KEYIDAAAAA.*KEYIDOTHER|KEYIDOTHER.*KEYIDAAAAA/);
  const twice = setup(t);
  await assert.rejects(twice.go({ appleKeyFile: appleFile(twice.dir, "KEYIDBBBBB"), appleKeySlot: "a" }), /slot b/);
  for (const context of [disagree, twice]) assert.ok(!context.fake.calls.some(({ args }) => args[0] === "keyvault" && args[2] === "set"));
});

test("C1: the Apple provider is not created from a slot whose Key ID tag or fingerprint doesn't match", async (t) => {
  for (const change of ["key-id", "fingerprint"]) {
    const cloud = withAppleKeyInVault(emptyCloud());
    if (change === "key-id") cloud.vault.secrets["apple-siwa-key-a-test"].tags["key-id"] = "KEYIDOTHER";
    else cloud.vault.secrets["apple-siwa-key-a-test"].value = APPLE_KEY.replace("APPLEKEY", "SWAPPEDK");
    const context = setup(t, { cloud });
    await assert.rejects(context.go(), /doesn't match|does not match/);
    assert.deepEqual(cloud.graph.providers, []);
  }
});

test("I3: the gateway's client secret in Key Vault is tagged with the keyId of the credential it holds", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const app = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.equal(app.passwordCredentials.length, 1);
  assert.equal(context.cloud.vault.secrets["entra-client-secret-test"].tags["key-id"], app.passwordCredentials[0].keyId);
});

// --- Task 7 re-review Minor 3 (Task 8) ---------------------------------------------------------------------------

test("Minor 3: re-importing a slot with a replacement key records the new Key ID, so the renewal can send it", async (t) => {
  // The plan's N2 path: test-a is revoked, a replacement is made in the Apple portal and imported into slot a.
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.vault.secrets["apple-siwa-key-a-test"].tags = { revoked: "true" };
  const context = setup(t, { cloud });
  await context.go({ appleKeyFile: appleFile(context.dir, "KEYIDREPLA"), appleKeySlot: "a" });
  const tags = cloud.vault.secrets["apple-siwa-key-a-test"].tags;
  assert.equal(tags["key-id"], "KEYIDREPLA");
  assert.equal(tags.fingerprint, fingerprint(APPLE_KEY));
  assert.ok(!Object.hasOwn(tags, "revoked"));
  assert.equal(context.readRecord().apple.keyIds.a, "KEYIDREPLA");
  assert.equal(context.readRecord().apple.keyIds.b, "KEYIDBBBBB");
  assert.match(context.logs.join("\n"), /apple\.keyIds\.a from KEYIDAAAAA to KEYIDREPLA; commit it to main/);
});

test("Minor 3: when the reset adds more than one credential, the Entra secret is written untagged and says so", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  const context = setup(t, { cloud });
  const runner = context.fake.runner;
  // An indistinguishable second credential prevents the run from guessing the tag.
  const racing = async (cmd, args, options) => {
    const result = await runner(cmd, args, options);
    const gateway = cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
    if (args.slice(0, 4).join(" ") === "ad app credential reset" && gateway && args.includes(gateway.appId)) {
      gateway.passwordCredentials.push({ keyId: "0d0d0d0d-0000-4000-8000-0000000000aa", displayName: args[args.indexOf("--display-name") + 1] });
    }
    return result;
  };
  await context.go({}, { runner: racing });
  const secret = cloud.vault.secrets["entra-client-secret-test"];
  assert.ok(secret, "the secret is still written");
  assert.ok(!Object.hasOwn(secret.tags ?? {}, "key-id"), "no guessed key-id tag");
  assert.match(context.logs.join("\n"), /could not tell which credential reset added \(2 new\); entra-client-secret-test is written untagged/);
});

test("Minor 3: a file name whose Key ID isn't 10 capital letters or digits isn't read as one", async (t) => {
  for (const name of ["AuthKey_keyidaaaaa.p8", "AuthKey_KEYID.p8", "AuthKey_KEYIDAAAAAA.p8", "AuthKey_KEYID-AAAA.p8"]) {
    const context = setup(t);
    const file = join(context.dir, name);
    writeFileSync(file, APPLE_KEY, { mode: 0o600 });
    await assert.rejects(context.go({ appleKeyFile: file, appleKeySlot: "a" }), /--apple-key-id/, name);
    assert.ok(!context.fake.calls.some(({ args }) => args[0] === "keyvault" && args[2] === "set"), name);
  }
});

// --- Task 8 review fix round 1 -----------------------------------------------------------------------------------

const GW_APP_ID = "0c0c0c0c-0000-4000-8000-00000000000c";
const GW_OBJECT_ID = "0b0b0b0b-0000-4000-8000-00000000000b";
const OLD_ENTRA = "Gw~old.entra.secret.value";
// The keys line a staging revision logs when it read `secret` as its Entra client secret, by the gateway's formatter.
const entraLine = (revision, secret) =>
  `2026-11-01T00:00:00Z desk-hosted: ${keysStartupLine(
    readConfig({
      DESK_SIGNING_KEY: SIGNING,
      DESK_CLIENT_KEY: SIGNING,
      DESK_ENTRA_TENANT_ID: TEST_TENANT,
      DESK_ENTRA_SUBDOMAIN: "ourobottest",
      DESK_ENTRA_CLIENT_ID: GW_APP_ID,
      DESK_ENTRA_CLIENT_SECRET: secret,
      DESK_ACCOUNTS_ENDPOINT: "https://stouroacctstest261e0b.table.core.windows.net",
      CONTAINER_APP_REVISION: revision,
    }),
  )}`;

// Staging with the Ouro settings, a gateway app holding one credential (k-old) that Key Vault's tag names, and a
// revision that logged the old secret. `pickUp` says whether a restart makes the gateway read Key Vault's newest value.
function entraRotation(t, { pickUp = true, tags = { "key-id": "k-old" }, credentials = [{ keyId: "k-old" }] } = {}) {
  const context = setup(t, { record: { tenant: { name: "ourobottest", subdomain: "ourobottest", id: TEST_TENANT }, gatewayApp: { appId: GW_APP_ID, objectId: GW_OBJECT_ID } } });
  const { cloud } = context;
  cloud.graph.apps.push({ displayName: "ouro-desk-hosted", appId: GW_APP_ID, id: GW_OBJECT_ID, passwordCredentials: structuredClone(credentials), web: { redirectUris: [] }, federated: [] });
  cloud.vault.secrets["entra-client-secret-test"] = { value: OLD_ENTRA, tags: structuredClone(tags) };
  const staging = addStaging(cloud, { shown: KV_REF_SHOWN(), secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING }, logsLine: false });
  const revision = staging.shown.properties.latestReadyRevisionName;
  staging.logs.push({ revision, text: entraLine(revision, OLD_ENTRA) });
  const state = { pickUp };
  const withPickUp = (runner) => async (cmd, args, options) => {
    const result = await runner(cmd, args, options);
    if (args.slice(0, 3).join(" ") === "containerapp revision restart" && state.pickUp) {
      staging.logs.push({ revision: args[args.indexOf("--revision") + 1], text: entraLine(args[args.indexOf("--revision") + 1], cloud.vault.secrets["entra-client-secret-test"].value) });
    }
    return result;
  };
  const go = (flags = { rotate: "entra-secret" }) => context.go(flags, { runner: withPickUp(context.fake.runner) });
  const credentialIds = () => cloud.graph.apps.find(({ appId }) => appId === GW_APP_ID).passwordCredentials.map(({ keyId }) => keyId);
  const goWith = (runnerFor, flags = { rotate: "entra-secret" }) => context.go(flags, { runner: withPickUp(runnerFor) });
  return { ...context, staging, state, go, goWith, credentialIds };
}

test("review 1: --rotate entra-secret writes nothing when the reset fails or prints an empty secret, and removes what the reset added", async (t) => {
  for (const failure of ["empty", "whitespace", "error"]) {
    const rotation = entraRotation(t);
    const runner = rotation.fake.runner;
    const broken = async (cmd, args, options) => {
      if (args.slice(0, 4).join(" ") === "ad app credential reset") {
        if (failure === "error") throw Object.assign(new Error("az ad app credential reset failed"), { stderr: "ERROR: AADSTS530084" });
        await runner(cmd, args, options);
        return { stdout: failure === "empty" ? "\n" : "two words\n" };
      }
      return runner(cmd, args, options);
    };
    await assert.rejects(rotation.goWith(broken), /empty|whitespace|failed/, failure);
    assert.equal(rotation.cloud.vault.secrets["entra-client-secret-test"].value, OLD_ENTRA, failure);
    assert.deepEqual(rotation.cloud.vault.secrets["entra-client-secret-test"].tags, { "key-id": "k-old" }, failure);
    assert.deepEqual(rotation.credentialIds(), ["k-old"], `${failure}: the added credential is removed again`);
    assert.deepEqual(rotation.staging.restarts, [], failure);
  }
});

test("review 1 and 2: --rotate entra-secret writes the new secret through stdin with both tags, and deletes the old credential only once the gateway logs the new fingerprint", async (t) => {
  const rotation = entraRotation(t);
  await rotation.go();
  const secret = rotation.cloud.vault.secrets["entra-client-secret-test"];
  assert.notEqual(secret.value, OLD_ENTRA);
  const [added] = rotation.credentialIds();
  assert.deepEqual(rotation.credentialIds(), [added], "only the new credential is left");
  assert.notEqual(added, "k-old");
  assert.deepEqual(secret.tags, { "key-id": added, "previous-key-id": "k-old" });
  assert.equal(rotation.staging.restarts.length, 1);
  const deleteIndex = rotation.fake.calls.findIndex(({ args }) => args.slice(0, 4).join(" ") === "ad app credential delete");
  const restartIndex = rotation.fake.calls.findIndex(({ args }) => args.slice(0, 3).join(" ") === "containerapp revision restart");
  assert.ok(restartIndex !== -1 && deleteIndex > restartIndex);
  assert.match(rotation.logs.join("\n"), new RegExp(`logs entra ${fingerprint(secret.value)}`));
  assertNoneOf(everythingShown(rotation), [secret.value, OLD_ENTRA]);
});

test("review 2: while the gateway still logs the old fingerprint the old credential is kept, and a later run finishes without adding another", async (t) => {
  const rotation = entraRotation(t, { pickUp: false });
  await assert.rejects(rotation.go(), /old credential k-old is kept/);
  const [, added] = rotation.credentialIds();
  assert.deepEqual(rotation.credentialIds(), ["k-old", added]);
  // Later the platform has read the new version: the rerun confirms it and deletes the old credential.
  rotation.state.pickUp = true;
  await rotation.go();
  assert.deepEqual(rotation.credentialIds(), [added]);
  assert.equal(rotation.fake.calls.filter(({ args }) => args.slice(0, 4).join(" ") === "ad app credential reset").length, 1);
});

test("review 2: an image that logs no entra fingerprint can't confirm the rotation, so the old credential is kept", async (t) => {
  const rotation = entraRotation(t, { pickUp: false });
  const revision = rotation.staging.shown.properties.latestReadyRevisionName;
  rotation.staging.logs.length = 0;
  rotation.staging.logs.push({ revision, text: gatewayLine(rotation.staging) });
  await assert.rejects(rotation.go(), /logs no entra fingerprint/);
  assert.equal(rotation.credentialIds().length, 2);
});

test("review 11: the rotation refuses before any write when it can't tell which credential the gateway holds", async (t) => {
  const rotation = entraRotation(t, { tags: {}, credentials: [{ keyId: "k-one" }, { keyId: "k-two" }] });
  await assert.rejects(rotation.go(), /key-id/);
  // Only the operator's own Key Vault role, which every vault read needs, may be written.
  assert.deepEqual(writes(rotation.fake).filter(({ args }) => args.slice(0, 3).join(" ") !== "role assignment create"), []);
  // With one credential on the app, an untagged secret can only be that one.
  const single = entraRotation(t, { tags: {}, credentials: [{ keyId: "k-only" }] });
  await single.go();
  assert.equal(single.cloud.vault.secrets["entra-client-secret-test"].tags["previous-key-id"], "k-only");
  assert.equal(single.credentialIds().length, 1);
});

test("review 1: the rotation refuses when az's current account isn't the env's tenant", async (t) => {
  const rotation = entraRotation(t);
  rotation.cloud.account.tenantId = "72f988bf-86f1-41af-91ab-2d7cd011db47";
  await assert.rejects(rotation.go(), /az login --tenant/);
  assert.deepEqual(writes(rotation.fake), []);
});

// Combined fix round (re-review N1, N2, M3, M4).
const isCall = (args, words) => args.slice(0, words.split(" ").length).join(" ") === words;
const resets = (fake) => fake.calls.filter(({ args }) => isCall(args, "ad app credential reset"));
const deletes = (fake) => fake.calls.filter(({ args }) => isCall(args, "ad app credential delete")).map(({ args }) => args[args.indexOf("--key-id") + 1]);
const tagsRead = (args) => isCall(args, "keyvault secret show") && args[args.indexOf("--query") + 1] === "tags";

test("combined round M3: a Key Vault value that reads back differently stops the rotation and keeps both credentials", async (t) => {
  const rotation = entraRotation(t);
  rotation.cloud.corruptKeyVaultWrites = true;
  await assert.rejects(rotation.go(), /reads back as .*old credential k-old is kept/);
  assert.equal(rotation.credentialIds().length, 2);
  assert.deepEqual(deletes(rotation.fake), []);
  assert.deepEqual(rotation.staging.restarts, []);
});

test("combined round M4: a previous-key-id tag alone is no rotation under way, so the run starts a fresh one instead of confirming the old secret", async (t) => {
  const rotation = entraRotation(t, { tags: { "key-id": "k-gone", "previous-key-id": "k-old" }, credentials: [{ keyId: "k-old" }] });
  await rotation.go();
  assert.equal(resets(rotation.fake).length, 1);
  const secret = rotation.cloud.vault.secrets["entra-client-secret-test"];
  assert.notEqual(secret.value, OLD_ENTRA);
  assert.deepEqual(rotation.credentialIds(), [secret.tags["key-id"]]);
});

test("combined round N2: each run names its credential uniquely and touches only its own, even with another run's credential on the app", async (t) => {
  const rotation = entraRotation(t);
  const runner = rotation.fake.runner;
  const app = () => rotation.cloud.graph.apps.find(({ appId }) => appId === GW_APP_ID);
  const alongside = async (cmd, args, options) => {
    const result = await runner(cmd, args, options);
    // Another run's reset lands at the same moment.
    if (isCall(args, "ad app credential reset")) app().passwordCredentials.push({ keyId: "k-other", displayName: "desk-gateway-test-2026-11-01T00:00:00Z-ffffff" });
    return result;
  };
  await rotation.goWith(alongside);
  const [reset] = resets(rotation.fake);
  assert.match(reset.args[reset.args.indexOf("--display-name") + 1], /^desk-gateway-test-2026-11-01T00:00:00Z-[0-9a-f]{6}$/);
  const own = rotation.cloud.vault.secrets["entra-client-secret-test"].tags["key-id"];
  assert.notEqual(own, "k-other");
  assert.deepEqual(rotation.credentialIds().sort(), ["k-other", own].sort());
  assert.deepEqual(deletes(rotation.fake), ["k-old"]);

  // A write that fails outright, with Key Vault still naming k-old, removes only this run's credential.
  const failing = entraRotation(t);
  const failRunner = failing.fake.runner;
  const refused = async (cmd, args, options) => {
    if (isCall(args, "ad app credential reset")) {
      const result = await failRunner(cmd, args, options);
      failing.cloud.graph.apps.find(({ appId }) => appId === GW_APP_ID).passwordCredentials.push({ keyId: "k-other", displayName: "desk-gateway-test-other" });
      return result;
    }
    if (isCall(args, "keyvault secret set")) throw Object.assign(new Error("az keyvault secret set failed"), { stderr: "ERROR: (BadRequest)" });
    return failRunner(cmd, args, options);
  };
  await assert.rejects(failing.goWith(refused), /Key Vault refused/);
  assert.deepEqual(failing.credentialIds().sort(), ["k-old", "k-other"]);
  assert.equal(deletes(failing.fake).length, 1);
  assert.notEqual(deletes(failing.fake)[0], "k-other");
});

test("combined round N2: a run stops before writing when Key Vault's tags changed under it, and removes only its own credential", async (t) => {
  const rotation = entraRotation(t);
  const runner = rotation.fake.runner;
  const raced = async (cmd, args, options) => {
    const result = await runner(cmd, args, options);
    if (isCall(args, "ad app credential reset")) {
      rotation.cloud.graph.apps.find(({ appId }) => appId === GW_APP_ID).passwordCredentials.push({ keyId: "k-other", displayName: "desk-gateway-test-other" });
      rotation.cloud.vault.secrets["entra-client-secret-test"] = { value: "Gw~other.run.secret", tags: { "key-id": "k-other", "previous-key-id": "k-old" } };
    }
    return result;
  };
  await assert.rejects(rotation.goWith(raced), /changed while this run|another rotation/);
  assert.deepEqual(rotation.cloud.vault.secrets["entra-client-secret-test"], { value: "Gw~other.run.secret", tags: { "key-id": "k-other", "previous-key-id": "k-old" } });
  assert.deepEqual(rotation.credentialIds().sort(), ["k-old", "k-other"]);
  assert.equal(rotation.fake.calls.filter(({ args }) => isCall(args, "keyvault secret set")).length, 0);
});

test("an incomplete vault reply during rotation is reconciled from the tag without writing twice", async (t) => {
  const rotation = entraRotation(t);
  const runner = rotation.fake.runner;
  const landedThenFailed = async (cmd, args, options) => {
    const result = await runner(cmd, args, options);
    if (isCall(args, "keyvault secret set")) throw Object.assign(new Error("az keyvault secret set failed"), { stderr: `${brokenReply}\n${options.input}` });
    return result;
  };
  await rotation.goWith(landedThenFailed);
  const secret = rotation.cloud.vault.secrets["entra-client-secret-test"];
  assert.equal(rotation.fake.calls.filter(({ args }) => isCall(args, "keyvault secret set")).length, 1);
  assertNoneOf(everythingShown(rotation), [secret.value]);
  assert.deepEqual(rotation.credentialIds(), [secret.tags["key-id"]]);
  assert.deepEqual(deletes(rotation.fake), ["k-old"]);
});

test("a stale tag after an uncertain rotation cannot discard a saved credential", async (t) => {
  const rotation = entraRotation(t);
  let written = false;
  const runner = async (cmd, args, options) => {
    if (written && isCall(args, "keyvault secret show")) return { stdout: JSON.stringify({ "key-id": "k-old" }) };
    const answer = await rotation.fake.runner(cmd, args, options);
    if (isCall(args, "keyvault secret set")) {
      written = true;
      throw Object.assign(new Error("az keyvault secret set failed"), { stderr: "ERROR: (InternalServerError)" });
    }
    return answer;
  };
  await assert.rejects(rotation.goWith(runner), /Both credentials are kept/);
  assert.deepEqual(deletes(rotation.fake), []);
  await rotation.go();
  assert.equal(resets(rotation.fake).length, 1);
  assert.deepEqual(rotation.credentialIds(), [rotation.cloud.vault.secrets["entra-client-secret-test"].tags["key-id"]]);
});

test("combined round N1: when Key Vault can't be read after a failed write, both credentials are kept and the operator is told what to rerun", async (t) => {
  const rotation = entraRotation(t);
  const runner = rotation.fake.runner;
  let written = false;
  const blind = async (cmd, args, options) => {
    if (written && isCall(args, "keyvault secret show")) throw Object.assign(new Error("az keyvault secret show failed"), { stderr: "ERROR: connection reset" });
    const result = await runner(cmd, args, options);
    if (isCall(args, "keyvault secret set")) {
      written = true;
      throw Object.assign(new Error("az keyvault secret set failed"), { stderr: "ERROR: connection reset" });
    }
    return result;
  };
  await assert.rejects(rotation.goWith(blind), (error) => {
    assert.match(error.message, /can't tell whether .*entra-client-secret-test holds/i);
    assert.match(error.message, /--rotate entra-secret/);
    assert.match(error.message, /az ad app credential delete --id/);
    return true;
  });
  assert.equal(rotation.credentialIds().length, 2);
  assert.deepEqual(deletes(rotation.fake), []);
  // The write had landed, so the rerun finds the rotation under way and finishes it without another reset.
  await rotation.go();
  assert.equal(resets(rotation.fake).length, 1);
  assert.deepEqual(rotation.credentialIds(), [rotation.cloud.vault.secrets["entra-client-secret-test"].tags["key-id"]]);
});

test("review 3: --rotate signing-key --emergency replaces both keys and drops the previous key, in production too, and confirms the startup line", async (t) => {
  const context = setup(t, { env: "prod" });
  const shown = { ...structuredClone(shownFixture), name: "ouro-desk-hosted" };
  const app = addContainerApp(context.cloud, { name: "ouro-desk-hosted", shown, secrets: { ...APP_SECRETS, "desk-signing-key": SIGNING, "desk-client-key": SIGNING, "desk-signing-key-previous": "7".repeat(64) }, readYaml: (path) => readFileSync(path, "utf8") });
  app.onUpdate = (updated) => {
    const name = `ouro-desk-hosted--${String(Number(updated.shown.properties.latestReadyRevisionName.split("--")[1] ?? 0) + 1).padStart(7, "0")}`;
    updated.shown.properties.latestReadyRevisionName = name;
    updated.logs.push({ revision: name, text: gatewayLine(updated) });
  };
  await context.go({ rotate: "signing-key", emergency: true });
  assert.notEqual(app.secrets["desk-signing-key"], SIGNING);
  assert.notEqual(app.secrets["desk-client-key"], SIGNING);
  assert.notEqual(app.secrets["desk-client-key"], app.secrets["desk-signing-key"]);
  assert.notEqual(app.secrets["desk-signing-key-previous"], "7".repeat(64));
  const env = app.shown.properties.template.containers[0].env.map(({ name }) => name);
  assert.ok(!env.includes("DESK_SIGNING_KEY_PREVIOUS") && !env.includes("DESK_SIGNING_KEY_PREVIOUS_UNTIL"));
  assert.ok(app.shown.properties.configuration.secrets.find(({ name }) => name === "entra-client-secret").keyVaultUrl);
  assert.match(context.logs.join("\n"), /every client must register and sign in again/);
  assertNoneOf(everythingShown(context), [SIGNING, app.secrets["desk-signing-key"], app.secrets["desk-client-key"]]);
  // Without --emergency, production is still refused, and --emergency goes only with --rotate signing-key.
  await assert.rejects(context.go({ rotate: "signing-key" }), /--env test/);
  assert.throws(() => parseFlags(["--env", "prod", "--emergency"]), /--emergency/);
  assert.equal(parseFlags(["--env", "prod", "--rotate", "signing-key", "--emergency"]).flags.emergency, true);
  assert.equal(parseFlags(["--env", "prod", "--rotate", "entra-secret"]).flags.rotate, "entra-secret");
});

// --- The live spike (2026-10-11) ------------------------------------------------------------------------------------

// No call uses IdentityUserFlow.ReadWrite.All: authenticationEventsFlows take EventListener.* (round 2, m3).
const ADMIN_ROLE_NAMES = ["IdentityProvider.ReadWrite.All", "EventListener.ReadWrite.All", "Policy.ReadWrite.AuthenticationMethod", "Application.ReadWrite.All"];
const IDENTITY_PATHS = /identity\/identityProviders|identity\/authenticationEventsFlows|policies\/authenticationMethodsPolicy/;

// A tenant as the spike left it: the admin app with its roles and keychain secret, and an Apple provider with a GUID id.
function spikeTenant(cloud = emptyCloud()) {
  const admin = { appId: "8d518663-4a25-4c58-ba35-3ec34fa99072", id: "ad000000-0000-4000-8000-0000000000ad", displayName: "ouro-identity-admin", web: { redirectUris: [] }, api: { requestedAccessTokenVersion: null }, passwordCredentials: [{ keyId: "kc-1", displayName: "agent-keychain", endDateTime: "2027-01-09T00:00:00Z", secretText: "Kc8~spikeKeychainSecret.value_1" }], requiredResourceAccess: [], federated: [] };
  cloud.graph.apps.push(admin);
  cloud.graph.sps.push({ id: "ad000000-0000-4000-8000-0000000000sp", appId: admin.appId, appRoleAssignments: Object.values(GRAPH_ROLES), flowLinkLag: 0 });
  cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`] = { account: admin.appId, password: "Kc8~spikeKeychainSecret.value_1" };
  cloud.graph.providers.push({ id: "18fc0b27-71d7-4192-9fd0-03735a28864e", "@odata.type": APPLE_TYPE, developerId: "743GT2AJ24", serviceId: "bot.ouro.identity.test", keyId: "J99VQR95QH", certificateData: "QUJD" });
  return { cloud, admin };
}

test("spike 1: the Apple provider is created with certificateData as the key's Base64 body, and Graph's 400 for a PEM would have caught the old code", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const provider = context.cloud.graph.providers[0];
  assert.equal(provider.certificateData, APPLE_KEY.split("\n")[1]);
  assert.doesNotMatch(provider.certificateData, /-----|\n/);
  // The fake refuses a whole PEM, as Graph does.
  const { fetch } = context.fake;
  const token = await (await fetch(`https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: context.readRecord().adminApp.appId, client_secret: context.cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`].password }).toString() })).json();
  const refused = await fetch(`https://graph.microsoft.com/v1.0/identity/identityProviders/${provider.id}`, { method: "PATCH", headers: { Authorization: `Bearer ${token.access_token}` }, body: JSON.stringify({ "@odata.type": APPLE_TYPE, certificateData: APPLE_KEY }) });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error.message, /should be a Base64 encoded string/);
});

test("spike 2: an existing Apple provider with a GUID id is adopted by its type, never created again, and its id recorded", async (t) => {
  const { cloud } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  const context = setup(t, { cloud });
  await context.go();
  assert.equal(cloud.graph.providers.length, 1);
  assert.ok(!context.fake.calls.some(({ cmd, args }) => cmd === "fetch" && args[0] === "POST" && args[1].endsWith("identity/identityProviders")));
  assert.equal(context.readRecord().apple.providerId, "18fc0b27-71d7-4192-9fd0-03735a28864e");
  assert.deepEqual(cloud.graph.flows[0].idps, ["EmailOtpSignup-OAUTH", "18fc0b27-71d7-4192-9fd0-03735a28864e"]);
  // Nothing in the scripts names B2C's fixed provider id.
  for (const file of ["provision-identity.mjs", "identity-checks.mjs", "identity-record.mjs", "admin-graph.mjs"]) {
    assert.doesNotMatch(readFileSync(new URL(`../infra/${file}`, import.meta.url), "utf8"), /Apple-Managed-OIDC/, file);
  }
});

test("spike 3: the email policy, the Apple provider and the user flow go through the admin app's app-only token, never az's delegated one", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  // az rest never touches the paths its delegated token can't reach.
  const viaAz = context.fake.calls.filter(({ cmd, args }) => cmd === "az" && args[0] === "rest" && IDENTITY_PATHS.test(args[args.indexOf("--url") + 1] ?? ""));
  assert.deepEqual(viaAz, []);
  const viaApp = context.fake.calls.filter(({ cmd, args }) => cmd === "fetch" && IDENTITY_PATHS.test(args[1]));
  assert.ok(viaApp.some(({ args }) => args[0] === "PATCH" && /authenticationMethodConfigurations\/email$/.test(args[1])));
  assert.ok(viaApp.some(({ args }) => args[0] === "POST" && /identity\/authenticationEventsFlows$/.test(args[1])));
  assert.deepEqual(context.cloud.graph.email, { state: "enabled", allowExternalIdToUseEmailOtp: "enabled" });
  // The admin app holds exactly its roles, granted through appRoleAssignments; az's portal-only admin-consent is never used.
  const admin = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-identity-admin");
  const adminSp = context.cloud.graph.sps.find(({ appId }) => appId === admin.appId);
  assert.deepEqual([...adminSp.appRoleAssignments].sort(), ADMIN_ROLE_NAMES.map((name) => GRAPH_ROLES[name]).sort());
  assert.ok(!context.fake.calls.some(({ args }) => args.includes("admin-consent")));
  // The gateway app's openid and profile are consented tenant-wide through an oauth2PermissionGrant.
  const gateway = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  const gatewaySp = context.cloud.graph.sps.find(({ appId }) => appId === gateway.appId);
  assert.deepEqual(context.cloud.graph.grants.map(({ clientId, consentType, resourceId, scope }) => ({ clientId, consentType, resourceId, scope })), [{ clientId: gatewaySp.id, consentType: "AllPrincipals", resourceId: GRAPH_SP_ID, scope: "openid profile" }]);
});

test("spike 3: the admin app's new secret reaches the keychain through stdin only, and a rerun reads it there instead of making another", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const admin = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-identity-admin");
  assert.equal(admin.passwordCredentials.length, 1);
  const item = context.cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`];
  assert.equal(item.account, admin.appId);
  assert.equal(item.password, admin.passwordCredentials[0].secretText);
  // 90 days, as the spike's.
  assert.equal(admin.passwordCredentials[0].endDateTime, "2027-01-30");
  // The secret went to `security -i` on stdin, and appears in no argv, log or record.
  const store = context.fake.calls.find(({ cmd, args }) => cmd === "security" && args[0] === "-i");
  assert.ok(store.input.includes(item.password));
  assertNoneOf(everythingShown(context), [item.password]);
  assertNoneOf(JSON.stringify(context.readRecord()), [item.password]);
  // The token request carries it in its body only, never in the URL.
  const fetches = context.fake.calls.filter(({ cmd }) => cmd === "fetch");
  assert.ok(fetches.every(({ args }) => !args.join(" ").includes(item.password)));
  assert.ok(fetches.some(({ args, input }) => args[1].endsWith("/oauth2/v2.0/token") && new URLSearchParams(input).get("client_secret") === item.password));
  assert.ok(fetches.filter(({ args }) => !args[1].endsWith("/oauth2/v2.0/token")).every(({ input }) => !String(input ?? "").includes(item.password)));
  context.fake.calls.length = 0;
  await context.go();
  assert.deepEqual(writes(context.fake), []);
  assert.equal(admin.passwordCredentials.length, 1);
});

test("spike 3: an admin app and keychain secret made earlier (by the spike) are adopted, and a secret Entra refuses is replaced", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  const context = setup(t, { cloud });
  await context.go();
  assert.equal(cloud.graph.apps.filter(({ displayName }) => displayName === "ouro-identity-admin").length, 1);
  assert.equal(admin.passwordCredentials.length, 1, "no new credential while the keychain's works");
  assert.equal(context.readRecord().adminApp.appId, admin.appId);
  // The keychain's secret expired: the next run adds a credential and replaces the keychain item.
  admin.passwordCredentials[0].endDateTime = "2026-10-01T00:00:00Z";
  cloud.now = NOW;
  await context.go();
  assert.equal(admin.passwordCredentials.length, 2);
  assert.equal(cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`].password, admin.passwordCredentials[1].secretText);
});

test("spike 3: a new admin secret refused for a while, and roles not yet in its token, are waited for", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  const context = setup(t, { cloud });
  // Every new credential is refused for its first two token requests (AADSTS7000215), as Entra does for a fresh secret.
  const reset = context.fake.runner;
  const runner = async (cmd, args, options) => {
    const result = await reset(cmd, args, options);
    if (cmd === "az" && args.join(" ").startsWith("ad app credential reset")) for (const app of cloud.graph.apps) for (const credential of app.passwordCredentials) credential.pendingFor ??= 2;
    return result;
  };
  await context.go({}, { runner });
  assert.equal(cloud.graph.providers.length, 1);
});

test("spike 3: a dry run reads the tenant's settings through the admin app when it can sign in, and writes nothing", async (t) => {
  const { cloud } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.graph.email = { state: "enabled", allowExternalIdToUseEmailOtp: "enabled" };
  const context = setup(t, { cloud });
  await context.go({ dryRun: true });
  assert.deepEqual(writes(context.fake), []);
  const shown = context.logs.join("\n");
  assert.doesNotMatch(shown, /can't sign in yet/);
  assert.doesNotMatch(shown, /email one-time code|==> Apple provider/);
  assert.match(shown, /would run: graph POST https:\/\/graph\.microsoft\.com\/v1\.0\/identity\/authenticationEventsFlows/);
  assertNoneOf(everythingShown(context), ["Kc8~spikeKeychainSecret.value_1"]);
});

test("spike 4: a user flow refuses a brand-new service principal for about 30 seconds, so linking the gateway app retries until Graph accepts it", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.flowLinkLag = 3;
  const context = setup(t, { cloud });
  await context.go();
  const gateway = cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  assert.deepEqual(cloud.graph.flows[0].apps, [gateway.appId]);
  const links = context.fake.calls.filter(({ cmd, args }) => cmd === "fetch" && args[0] === "POST" && args[1].endsWith("includeApplications"));
  assert.equal(links.length, 4);
  // A link that never takes stops with the reason.
  const stuck = withAppleKeyInVault(emptyCloud());
  stuck.flowLinkLag = 1000;
  const second = setup(t, { cloud: stuck });
  await assert.rejects(second.go(), /application id .* is invalid/i);
});

test("a user flow link that Graph answers with a failure of its own may have worked, so it isn't sent again", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  let links = 0;
  const fetch = async (url, options) => {
    if (options.method !== "POST" || !url.endsWith("includeApplications")) return context.fake.fetch(url, options);
    links += 1;
    return new Response(JSON.stringify({ error: { code: "ServiceError", message: "The application id app is invalid" } }), { status: 503 });
  };
  await assert.rejects(context.go({}, { fetch }), /HTTP 503/);
  assert.equal(links, 1);
});

for (const [what, fail] of [
  ["whose answer breaks off", () => new Response(new ReadableStream({ start: (stream) => stream.error(new Error("The application id app is invalid")) }), { status: 201 })],
  ["whose connection fails partway", () => {
    throw new TypeError("The application id app is invalid", { cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }) });
  }],
]) {
  test(`a user flow link ${what} isn't sent again, even when the failure reads like a refusal`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    let links = 0;
    const fetch = async (url, options) => {
      const answer = await context.fake.fetch(url, options);
      if (options.method !== "POST" || !url.endsWith("includeApplications")) return answer;
      links += 1;
      return fail();
    };
    await assert.rejects(context.go({}, { fetch }), /graph\.microsoft\.com.*may or may not have been made/);
    assert.equal(links, 1);
  });
}

const restPost = (args, path) => args[0] === "rest" && args[2] === "post" && args[4].endsWith(path);
test("a partial permission read never resends a scope, and a later missing scope is added alone", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  const batches = [];
  let behind = false;
  const runner = async (cmd, args, options) => {
    const result = await context.fake.runner(cmd, args, options);
    if (isCall(args, "ad app permission add") && args.some((arg) => arg.endsWith("=Scope"))) {
      batches.push(args.slice(args.indexOf("--api-permissions") + 1));
      behind = batches.length === 1;
    }
    if (behind && isCall(args, "ad app list") && args.includes("ouro-desk-hosted")) {
      behind = false;
      const apps = JSON.parse(result.stdout);
      apps[0].access[0].resourceAccess.pop();
      return { stdout: JSON.stringify(apps) };
    }
    return result;
  };
  await context.go({}, { runner });
  assert.equal(behind, false);
  assert.equal(batches.length, 1);
  const gateway = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  const missing = gateway.requiredResourceAccess[0].resourceAccess.pop();
  await context.go({}, { runner });
  assert.deepEqual(batches.slice(1), [[`${missing.id}=Scope`]]);
});

test("a 503 mentioning a missing resource does not repeat a permission add that arrived", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  let attempts = 0;
  const runner = async (cmd, args, options) => {
    const answer = await context.fake.runner(cmd, args, options);
    if (isCall(args, "ad app permission add")) {
      attempts += 1;
      throw Object.assign(new Error("HTTP 503"), { stderr: "ERROR: Service Unavailable (Request_ResourceNotFound)" });
    }
    return answer;
  };
  await assert.rejects(context.go({}, { runner }), /may or may not have been made.*Check/);
  assert.equal(attempts, 1);
});

for (const what of ["email", "app", "both app settings"]) {
  test(`a stale read of ${what} settles without resending an update`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    await context.go();
    const gateway = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
    if (what === "email") context.cloud.graph.email.state = "disabled";
    else gateway.api.requestedAccessTokenVersion = null;
    if (what === "both app settings") gateway.web.redirectUris = [];
    let updates = 0;
    let reads = 0;
    const runner = async (cmd, args, options) => {
      const answer = await context.fake.runner(cmd, args, options);
      if (isCall(args, "ad app update")) updates += 1;
      if (what !== "email" && updates && isCall(args, "ad app list") && args.includes("ouro-desk-hosted") && ++reads === 1) {
        return { stdout: JSON.stringify(JSON.parse(answer.stdout).map((app) => ({ ...app, tokenVersion: null }))) };
      }
      return answer;
    };
    const fetch = async (url, options) => {
      const answer = await context.fake.fetch(url, options);
      if (what !== "email" || !url.endsWith("/email")) return answer;
      if (options.method === "PATCH") updates += 1;
      else if (updates && ++reads === 1) return Response.json({ state: "disabled" });
      return answer;
    };
    await context.go({}, { runner, fetch });
    assert.equal(updates, what === "both app settings" ? 2 : 1);
    assert.ok(reads >= 2);
    assert.ok(gateway.web.redirectUris.length);
    assert.equal(gateway.api.requestedAccessTokenVersion, 2);
    assert.equal(context.cloud.graph.email.state, "enabled");
  });
}

test("a slow directory after an update doesn't recreate anything the run already found", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const { graph } = context.cloud;
  const gateway = graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
  const record = context.readRecord();
  gateway.api.requestedAccessTokenVersion = null;
  graph.grants[0].scope = "openid";
  const start = context.fake.calls.length;
  let hideGrant = false;
  let hideApple = false;
  const runner = async (cmd, args, options) => {
    const answer = await context.fake.runner(cmd, args, options);
    if (isCall(args, "ad app update")) {
      for (const item of [...graph.apps, ...graph.sps, ...graph.flows]) item.hiddenFor = 2;
      hideGrant = hideApple = true;
    }
    if (hideGrant && isCall(args, "rest --method get") && args[4].includes("oauth2PermissionGrants?")) {
      hideGrant = false;
      return { stdout: JSON.stringify({ value: [] }) };
    }
    return answer;
  };
  const fetch = async (url, options) => {
    const answer = await context.fake.fetch(url, options);
    if (hideApple && options.method === "GET" && url.endsWith("/identity/identityProviders")) {
      hideApple = false;
      return Response.json({ value: [] });
    }
    return answer;
  };
  await context.go({}, { runner, fetch });
  assert.deepEqual(context.fake.calls.slice(start).filter(({ write }) => write).map(({ args }) => args.slice(0, 3).join(" ")), ["ad app update", "rest --method patch"]);
  assert.equal(hideGrant || hideApple, false);
  assert.equal(gateway.api.requestedAccessTokenVersion, 2);
  assert.equal(graph.grants[0].scope, "openid profile");
  assert.deepEqual(context.readRecord(), record);
});

test("an incomplete reread cannot replace a gateway secret, drop consent or add existing links again", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const { graph, vault } = context.cloud;
  const original = structuredClone(vault.secrets["entra-client-secret-test"]);
  graph.grants[0].scope = "User.Read openid";
  const start = context.fake.calls.length;
  const hidden = new Set();
  let updated = false;
  const hideOnce = (key) => {
    if (!updated || hidden.has(key)) return false;
    hidden.add(key);
    return true;
  };
  const runner = async (cmd, args, options) => {
    const answer = await context.fake.runner(cmd, args, options);
    if (isCall(args, "rest --method patch")) updated = true;
    if (isCall(args, "ad app list") && args.includes("ouro-desk-hosted") && hideOnce("credential")) {
      return { stdout: JSON.stringify([{ ...JSON.parse(answer.stdout)[0], passwords: 0, access: [] }]) };
    }
    if (isCall(args, "ad app federated-credential list") && hideOnce("federation")) return { stdout: "" };
    if (isCall(args, "rest --method get")) {
      if (args[4].includes("servicePrincipals?") && hideOnce("Graph")) return { stdout: '{"value":[]}' };
      if (args[4].includes("oauth2PermissionGrants?")) {
        const scope = hideOnce("consent") ? "openid" : hideOnce("reordered") ? "openid User.Read" : null;
        if (scope) return { stdout: JSON.stringify({ value: [{ ...graph.grants[0], scope }] }) };
      }
      if (args[4].endsWith("/appRoleAssignments") && hideOnce("role")) return { stdout: '{"value":[]}' };
    }
    return answer;
  };
  const fetch = async (url, options) => {
    const answer = await context.fake.fetch(url, options);
    if (options.method === "GET" && url.includes("/authenticationEventsFlows/") && hideOnce(url)) return Response.json({ value: [] });
    return answer;
  };
  await context.go({}, { runner, fetch });
  assert.equal(hidden.size, 8);
  assert.equal(context.fake.calls.slice(start).filter(({ write }) => write).length, 1);
  assert.deepEqual(vault.secrets["entra-client-secret-test"], original);
  assert.equal(graph.grants[0].scope, "User.Read openid profile");
});

test("a credential seen while waiting for permissions isn't replaced when another replica misses it", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  await context.go();
  const { graph } = context.cloud;
  graph.sps.find(({ appId }) => appId === adminApp(context.cloud).appId).appRoleAssignments.pop();
  const start = context.fake.calls.length;
  let reads = 0;
  const runner = async (cmd, args, options) => {
    const answer = await context.fake.runner(cmd, args, options);
    if (isCall(args, "ad app list") && args.includes("ouro-desk-hosted")) {
      const [app] = JSON.parse(answer.stdout);
      reads += 1;
      if (reads === 1 || reads === 3) app.passwords = 0;
      if (reads === 2) app.access = [];
      return { stdout: JSON.stringify([app]) };
    }
    return answer;
  };
  await context.go({}, { runner });
  assert.ok(reads >= 4);
  assert.equal(context.fake.calls.slice(start).filter(({ write }) => write).length, 1);
});

for (const older of [0, 1]) {
  test(`setup stops if the new gateway credential stays invisible (prior count: ${older})`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    if (older) {
      await context.go();
      delete context.cloud.vault.secrets["entra-client-secret-test"];
      context.fake.calls.length = 0;
      context.logs.length = 0;
    }
    context.cloud.credentialListLag = 1000;
    const runner = async (cmd, args, options) => {
      const answer = await context.fake.runner(cmd, args, options);
      if (isCall(args, "ad app list") && args.includes("ouro-desk-hosted")) {
        return { stdout: JSON.stringify(JSON.parse(answer.stdout).map((app) => ({ ...app, passwords: older }))) };
      }
      return answer;
    };
    await assert.rejects(context.go({}, { runner }), /credentials.*ouro-desk-hosted.*Graph doesn't show/);
    const gateway = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
    assert.equal(gateway.passwordCredentials.length, older + 1);
    assert.equal(gateway.passwordCredentials.at(-1).secretText, context.cloud.vault.secrets["entra-client-secret-test"].value);
    assert.equal(context.fake.calls.filter(({ args }) => isCall(args, "keyvault secret set") && args.includes("entra-client-secret-test")).length, 1);
    assert.equal(credentialDeletes(context.fake).length, 0);
    assert.ok(!context.logs.some((line) => line.includes("everything is in place")));
  });
}

for (const missing of ["vault secret", "email provider", "email provider seen during retry"]) {
  test(`a missing ${missing} on reread stops setup without replacing it or blaming Apple`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    await context.go();
    context.cloud.graph.email.state = "disabled";
    const start = context.fake.calls.length;
    let updated = false;
    let lists = 0;
    const runner = async (cmd, args, options) => {
      const answer = await context.fake.runner(cmd, args, options);
      if (updated && missing === "vault secret" && isCall(args, "keyvault secret list")) return { stdout: "" };
      return answer;
    };
    const fetch = async (url, options) => {
      const answer = await context.fake.fetch(url, options);
      if (options.method === "PATCH") updated = true;
      if (missing !== "vault secret" && url.includes("/authenticationEventsFlows/") && url.endsWith("/identityProviders")) {
        lists += 1;
        if (missing === "email provider" && !updated) return answer;
        const id = missing === "email provider seen during retry" && lists === 2 ? "EmailOtpSignup-OAUTH" : context.cloud.graph.providers[0].id;
        return Response.json({ value: [{ id }] });
      }
      return answer;
    };
    await assert.rejects(context.go({}, { runner, fetch }), missing === "vault secret" ? /Key Vault no longer lists.*--query tags/ : /full list of identity providers/);
    assert.equal(context.fake.calls.slice(start).filter(({ write }) => write).length, 1);
  });
}

for (const result of ["missing", "replaced", "duplicated"]) {
  test(`an updated app is ${result} in the list: check the original before rerunning`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    await context.go();
    const gateway = context.cloud.graph.apps.find(({ displayName }) => displayName === "ouro-desk-hosted");
    gateway.api.requestedAccessTokenVersion = null;
    const start = context.fake.calls.length;
    let updated = false;
    let waits = 0;
    const runner = async (cmd, args, options) => {
      const answer = await context.fake.runner(cmd, args, options);
      if (isCall(args, "ad app update")) updated = true;
      if (updated && isCall(args, "ad app list") && args.includes(gateway.displayName)) {
        const [app] = JSON.parse(answer.stdout);
        const other = { ...app, appId: "another-app" };
        return { stdout: JSON.stringify(result === "missing" ? [] : result === "replaced" ? [other] : [app, other]) };
      }
      return answer;
    };
    await assert.rejects(context.go({}, { runner, sleep: async () => { waits += 1; } }), (error) => {
      assert.match(error.message, /az ad app list --display-name ouro-desk-hosted/);
      assert.ok(error.message.includes(gateway.appId));
      assert.doesNotMatch(error.message, /created by this run|delete/i);
      if (result === "replaced") assert.match(error.message, /another-app/);
      return true;
    });
    if (result === "missing") assert.ok(waits > 0);
    assert.equal(context.readRecord().gatewayApp.appId, gateway.appId);
    assert.equal(context.fake.calls.slice(start).filter(({ write }) => write).length, 1);
  });
}

for (const [what, makes, reads, behind] of [
  ["the gateway's permissions", (args) => isCall(args, "ad app permission add"), (args) => isCall(args, "ad app list"), (stdout) => JSON.stringify(JSON.parse(stdout || "[]").map((app) => ({ ...app, access: [] })))],
  ["the consent", (args) => restPost(args, "oauth2PermissionGrants"), (args) => args[0] === "rest" && args[2] === "get" && args[4].includes("oauth2PermissionGrants?"), () => JSON.stringify({ value: [] })],
  ["an app's roles", (args) => restPost(args, "appRoleAssignments"), (args) => args[0] === "rest" && args[2] === "get" && args[4].endsWith("appRoleAssignments"), () => JSON.stringify({ value: [] })],
  ["the workflow's credential", (args) => isCall(args, "ad app federated-credential create"), (args) => isCall(args, "ad app federated-credential list"), () => ""],
  ["the gateway's secret", (args) => isCall(args, "ad app credential reset") && args.some((arg) => arg.startsWith("desk-gateway-test-")), (args) => isCall(args, "ad app list"), (stdout) => JSON.stringify(JSON.parse(stdout || "[]").map((app) => ({ ...app, passwords: 0 })))],
]) {
  test(`a list that is behind doesn't make the run send ${what} again`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    const sent = [];
    let stale = false;
    let staleReads = 0;
    const runner = async (cmd, args, options) => {
      const answer = await context.fake.runner(cmd, args, options);
      if (cmd !== "az") return answer;
      if (makes(args)) {
        sent.push(JSON.stringify([args, options?.input]));
        stale = true;
      } else if (stale && reads(args)) {
        stale = false;
        staleReads += 1;
        return { ...answer, stdout: behind(answer.stdout) };
      }
      return answer;
    };
    await context.go({}, { runner });
    assert.ok(staleReads > 0);
    assert.ok(sent.length > 0);
    assert.equal(new Set(sent).size, sent.length);
    assert.match(context.logs.at(-1), /everything is in place/);
  });
}

test("a list that is behind doesn't make the run add the Apple provider again", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  let posts = 0;
  let stale = false;
  const fetch = async (url, options) => {
    const answer = await context.fake.fetch(url, options);
    if (!url.endsWith("/v1.0/identity/identityProviders")) return answer;
    if (options.method === "POST") {
      posts += 1;
      stale = true;
    } else if (stale) {
      stale = false;
      return new Response(JSON.stringify({ value: [] }));
    }
    return answer;
  };
  await context.go({}, { fetch });
  assert.equal(posts, 1);
  assert.equal(stale, false);
});

for (const failure of ['ERROR: Service Unavailable({"error":{"code":"Request_ResourceNotFound"}})', 'ERROR: Gateway Time-out({"m":"NotFound"})']) {
  test(`a role grant through az that may have worked isn't sent again: ${failure}`, async (t) => {
    const context = setup(t);
    let posts = 0;
    const runner = async (cmd, args, options) => {
      if (cmd !== "az" || !restPost(args, "appRoleAssignments")) return context.fake.runner(cmd, args, options);
      posts += 1;
      throw Object.assign(new Error(`az rest failed: ${failure}`), { stderr: failure });
    };
    await assert.rejects(context.go({}, { runner }), /graph\.microsoft\.com.*may or may not have been made\. Check before/);
    assert.equal(posts, 1);
  });
}

test("adding a role to an app waits until Graph knows the app, as before", async (t) => {
  const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
  let refusals = 2;
  const runner = async (cmd, args, options) => {
    if (cmd === "az" && isCall(args, "ad app permission add") && args.some((arg) => /=Role$/.test(arg)) && refusals-- > 0) {
      const stderr = refusals ? "ERROR: Resource 'app' does not exist or one of its queried reference-property objects are not present." : "ERROR: HTTP 404 (Request_ResourceNotFound)";
      throw Object.assign(new Error(`az ad app permission failed: ${stderr}`), { stderr });
    }
    return context.fake.runner(cmd, args, options);
  };
  await context.go({}, { runner });
  assert.ok(refusals < 0);
});

for (const [what, list] of [["the gateway app", "includeApplications"], ["Apple", "identityProviders"]]) {
  test(`a user flow list that is behind doesn't make the run link ${what} again`, async (t) => {
    const cloud = withAppleKeyInVault(emptyCloud());
    const context = setup(t, { cloud });
    let stale = 0;
    let made = false;
    const linkPosts = [];
    const fetch = async (url, options) => {
      const inFlow = url.includes("/authenticationEventsFlows/");
      if (options.method === "POST" && inFlow) linkPosts.push(url);
      if (options.method === "POST" && (list === "includeApplications" ? url.endsWith(list) : url.endsWith("/authenticationEventsFlows"))) {
        made = true;
        stale = 2;
      }
      if (options.method === "GET" && made && inFlow && url.endsWith(list) && stale-- > 0) return new Response(JSON.stringify({ value: [] }));
      return context.fake.fetch(url, options);
    };
    await context.go({}, { fetch });
    assert.equal(linkPosts.length, 1);
    assert.equal(cloud.graph.flows[0].apps.length, 1);
    assert.equal(cloud.graph.flows[0].idps.length, 2);
  });
}

// --- Spike fix round 2 (the scoped re-review) ------------------------------------------------------------------------

const adminApp = (cloud) => cloud.graph.apps.find(({ displayName }) => displayName === "ouro-identity-admin");
const credentialDeletes = (fake) => fake.calls.filter(({ cmd, args }) => cmd === "az" && args.slice(0, 4).join(" ") === "ad app credential delete");

test("a lost keychain write reply does not discard the working admin credential", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  const context = setup(t, { cloud });
  const runner = async (cmd, args, options) => {
    const answer = await context.fake.runner(cmd, args, options);
    if (cmd === "security" && args[0] === "-i") throw new Error(`lost reply: ${options.input}`);
    return answer;
  };
  await assert.rejects(context.go({}, { runner }), (error) => {
    assert.match(error.message, /keychain now holds.*credential .* is kept/);
    assertNoneOf(error.message, [cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`].password]);
    return true;
  });
  await context.go({}, { runner });
  assert.equal(admin.passwordCredentials.length, 2);
  assert.equal(credentialDeletes(context.fake).length, 0);
});

test("an inaccessible keychain after a write does not count as an absent item", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  const context = setup(t, { cloud });
  let wrote = false;
  const runner = async (cmd, args, options) => {
    if (wrote && cmd === "security" && args[0] === "find-generic-password") {
      throw Object.assign(new Error("security failed"), { stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed." });
    }
    if (cmd === "security" && args[0] === "-i") wrote = true;
    return context.fake.runner(cmd, args, options);
  };
  await assert.rejects(context.go({}, { runner }), /could not be verified.*credential .* is kept/);
  assert.equal(credentialDeletes(context.fake).length, 0);
  assert.ok(admin.passwordCredentials.some(({ secretText }) => secretText === cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`].password));
});

test("overlapping admin resets in one second clean up only the rejected run's credential", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  const first = setup(t, { cloud });
  await first.go();
  const working = cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`].password;
  const second = setup(t, { cloud });
  cloud.keychain = {};
  cloud.keychainWrite = "fail";
  cloud.credentialListLag = 2;
  await assert.rejects(second.go({}, { now: () => NOW + 500 }), /security -i failed/);
  assert.equal(credentialDeletes(second.fake).length, 1);
  assert.ok(admin.passwordCredentials.some(({ secretText }) => secretText === working));
});

test("round 2 I1: when the keychain refuses the admin secret, exactly the credential this run created is deleted, once Graph lists it", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  cloud.keychainWrite = "fail";
  // Graph lists the new credential only on the third list.
  cloud.credentialListLag = 2;
  const context = setup(t, { cloud });
  await assert.rejects(context.go(), /security -i failed/);
  const deletes = credentialDeletes(context.fake);
  assert.equal(deletes.length, 1);
  assert.notEqual(deletes[0].args[deletes[0].args.indexOf("--key-id") + 1], "kc-1", "the spike's credential is never deleted");
  assert.deepEqual(admin.passwordCredentials.map(({ keyId }) => keyId), ["kc-1"]);
  assert.match(context.logs.join("\n"), /removed the unsaved credential/);
});

test("round 2 I1: a keychain item that reads back as a different secret makes the run delete its own credential", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  cloud.keychainWrite = "corrupt";
  const context = setup(t, { cloud });
  await assert.rejects(context.go(), /doesn't read back/);
  assert.equal(credentialDeletes(context.fake).length, 1);
  assert.deepEqual(admin.passwordCredentials.map(({ keyId }) => keyId), ["kc-1"]);
});

test("round 2 m1: a secret this run made that Entra still refuses stops the run instead of minting a second one", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  const context = setup(t, { cloud });
  const runner = async (cmd, args, options) => {
    const result = await context.fake.runner(cmd, args, options);
    if (cmd === "az" && args.join(" ").startsWith("ad app credential reset")) for (const credential of admin.passwordCredentials) credential.pendingFor ??= 10_000;
    return result;
  };
  await assert.rejects(context.go({}, { runner }), /new secret is still refused; run this again in a few minutes/);
  assert.equal(admin.passwordCredentials.length, 2, "the spike's and this run's, no third");
  assert.equal(credentialDeletes(context.fake).length, 0, "the pending credential is kept for the rerun");
});

test("round 2 m1: a refused secret this run didn't make is not waited for; one this run made is", async () => {
  const { createAdminGraph } = await import("../infra/admin-graph.mjs");
  let tokenRequests = 0;
  let sleeps = 0;
  const fetch = async () => {
    tokenRequests += 1;
    return new Response(JSON.stringify({ error: "invalid_client", error_description: "AADSTS7000215" }), { status: 401 });
  };
  const stale = createAdminGraph({ tenantId: TEST_TENANT, appId: "app", secret: "s", fetch, sleep: async () => (sleeps += 1), fresh: () => false });
  await assert.rejects(stale.token(), (error) => error.code === "invalid_client");
  assert.deepEqual([tokenRequests, sleeps], [1, 0]);
  tokenRequests = 0;
  const fresh = createAdminGraph({ tenantId: TEST_TENANT, appId: "app", secret: "s", fetch, sleep: async () => (sleeps += 1), fresh: () => true, tries: 3 });
  await assert.rejects(fresh.token(), (error) => error.code === "invalid_client");
  assert.deepEqual([tokenRequests, sleeps], [4, 3]);
});

test("round 2 m2: an Apple provider that exists is never answered with the admin-center steps, even when the admin app can't sign in yet", async (t) => {
  const { cloud } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  const context = setup(t, { cloud, record: { apple: { outcome: null, developerId: "743GT2AJ24", serviceId: "bot.ouro.identity.test", keyIds: { a: "KEYIDAAAAA", b: "KEYIDBBBBB" } } } });
  await context.go({ dryRun: true });
  const shown = context.logs.join("\n");
  assert.doesNotMatch(shown, /admin center|All identity providers/);
  assert.match(shown, /unknown until the ouro-identity-admin app can sign in/);
  // The steps after it are still listed.
  assert.match(shown, /==> GitHub environment identity/);
});

test("round 2 m3: the admin app is granted only the roles some call needs", async () => {
  const { ADMIN_ROLES } = await import("../infra/admin-graph.mjs");
  assert.deepEqual([...ADMIN_ROLES].sort(), [...ADMIN_ROLE_NAMES].sort());
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const row = readme.split("\n").find((line) => line.startsWith("| Admin app |"));
  const [granted, spikeApps] = row.split("2026-10-11 spike");
  for (const role of ADMIN_ROLE_NAMES) assert.ok(granted.includes(role), role);
  assert.ok(!granted.includes("IdentityUserFlow.ReadWrite.All"));
  // The spike-made apps hold four more, which nothing removes.
  for (const extra of ["IdentityUserFlow.ReadWrite.All", "Policy.ReadWrite.AuthenticationFlows", "User.Read.All", "AuditLog.Read.All"]) assert.ok(spikeApps.includes(extra), extra);
});

test("round 2 m4: a brand-new service principal's first role grants are retried through replication, and an existing grant counts as done", async (t) => {
  const cloud = withAppleKeyInVault(emptyCloud());
  cloud.grantLag = 2;
  const context = setup(t, { cloud });
  await context.go();
  const adminSp = cloud.graph.sps.find(({ appId }) => appId === adminApp(cloud).appId);
  assert.deepEqual([...adminSp.appRoleAssignments].sort(), ADMIN_ROLE_NAMES.map((name) => GRAPH_ROLES[name]).sort());
  // A stale read plans grants that exist; Graph's "already exists" is success.
  cloud.staleRoleReads = 5;
  const start = context.fake.calls.length;
  await context.go();
  const grants = context.fake.calls.slice(start).filter(({ args }) => restPost(args, "appRoleAssignments")).map(({ input }) => input);
  assert.ok(grants.length > 0);
  assert.equal(grants.length, new Set(grants).size);
  assert.equal(adminSp.appRoleAssignments.length, ADMIN_ROLE_NAMES.length);
});

test("round 2 m5: the README re-imports the spike's keys with --keep-file until Task 9 confirms outcome A", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const step = readme.split("\n").find((line) => line.startsWith("3. **Import both Apple keys**"));
  assert.match(step, /spike/);
  assert.match(step, /--keep-file/);
  assert.match(step, /Task 9/);
  assert.match(step.slice(step.indexOf("spike")), /--keep-file/);
});

test("round 2 m6: the admin token is fetched again when it expires or Graph answers 401", async () => {
  const { createAdminGraph } = await import("../infra/admin-graph.mjs");
  const claims = Buffer.from(JSON.stringify({ tid: TEST_TENANT, roles: ADMIN_ROLE_NAMES })).toString("base64url");
  let issued = 0;
  let clock = 0;
  let rejectNext = false;
  const fetch = async (url, { headers = {} } = {}) => {
    if (url.includes("/oauth2/v2.0/token")) {
      issued += 1;
      return new Response(JSON.stringify({ access_token: `h.${claims}.t${issued}`, expires_in: 3600 }), { status: 200 });
    }
    if (rejectNext) {
      rejectNext = false;
      return new Response(JSON.stringify({ error: { code: "InvalidAuthenticationToken", message: "Lifetime validation failed, the token is expired." } }), { status: 401 });
    }
    return new Response(JSON.stringify({ token: headers.Authorization.split(".").at(-1) }), { status: 200 });
  };
  const graph = createAdminGraph({ tenantId: TEST_TENANT, appId: "app", secret: "s", fetch, sleep: async () => {}, now: () => clock });
  assert.deepEqual(await graph.call("GET", "https://graph.microsoft.com/v1.0/x"), { token: "t1" });
  // An hour later the cached token has expired: a new one is fetched before the call.
  clock = 3600 * 1000;
  assert.deepEqual(await graph.call("GET", "https://graph.microsoft.com/v1.0/x"), { token: "t2" });
  // Graph refuses a token early: one refresh and one retry.
  rejectNext = true;
  assert.deepEqual(await graph.call("GET", "https://graph.microsoft.com/v1.0/x"), { token: "t3" });
  assert.equal(issued, 3);
});

test("round 2 m1: provisioning doesn't wait on an expired keychain secret it didn't make", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  const context = setup(t, { cloud });
  await context.go();
  // Reconciled; now the keychain's secret expires.
  admin.passwordCredentials[0].endDateTime = "2026-10-01T00:00:00Z";
  cloud.now = NOW;
  context.fake.calls.length = 0;
  await context.go();
  const withOld = context.fake.calls.filter(({ cmd, args, input }) => cmd === "fetch" && args[1].endsWith("/oauth2/v2.0/token") && new URLSearchParams(input).get("client_secret") === "Kc8~spikeKeychainSecret.value_1");
  assert.equal(withOld.length, 1);
  assert.equal(admin.passwordCredentials.length, 2);
});

// --- Spike fix round 3 ------------------------------------------------------------------------------------------------

test("round 3 r2-m1: a run that only granted a role doesn't wait on, or blame, an expired secret it didn't make", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  const context = setup(t, { cloud });
  await context.go();
  // ADMIN_ROLES gained a role the app lacks, and the keychain's secret expired.
  const adminSp = cloud.graph.sps.find(({ appId }) => appId === admin.appId);
  adminSp.appRoleAssignments = adminSp.appRoleAssignments.filter((id) => id !== GRAPH_ROLES["EventListener.ReadWrite.All"]);
  admin.passwordCredentials[0].endDateTime = "2026-10-01T00:00:00Z";
  cloud.now = NOW;
  context.fake.calls.length = 0;
  await context.go();
  const withOld = context.fake.calls.filter(({ cmd, args, input }) => cmd === "fetch" && args[1].endsWith("/oauth2/v2.0/token") && new URLSearchParams(input).get("client_secret") === "Kc8~spikeKeychainSecret.value_1");
  assert.equal(withOld.length, 1, "no wait on a secret this run didn't make");
  assert.equal(admin.passwordCredentials.length, 2, "the expired one is replaced in the same run");
  assert.ok(adminSp.appRoleAssignments.includes(GRAPH_ROLES["EventListener.ReadWrite.All"]));
});

test("round 3 r2-m2: a working secret is stored even when Graph never lists its credential, and nothing is deleted", async (t) => {
  const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
  cloud.keychain = {};
  cloud.credentialListLag = 1_000_000;
  const context = setup(t, { cloud });
  await context.go();
  assert.equal(admin.passwordCredentials.length, 2);
  assert.equal(cloud.keychain[`ouro-identity-admin-${TEST_TENANT}`].password, admin.passwordCredentials[1].secretText);
  assert.equal(credentialDeletes(context.fake).length, 0);
  // The listing is never asked for on the success path.
  assert.ok(!context.fake.calls.some(({ cmd, args }) => cmd === "az" && args.slice(0, 4).join(" ") === "ad app credential list" && args.some((arg) => arg.includes("provision-identity-"))));
});

for (const [answer, stderr, stops] of [["a 503", 'ERROR: Service Unavailable({"message":"assignment already exists"})', true], ["a real refusal", 'ERROR: Bad Request({"error":{"message":"Permission being assigned already exists on the object"}})', false]]) {
  test(`${answer} that says a role grant already exists ${stops ? "stops the run" : "counts as done"}`, async (t) => {
    const context = setup(t, { cloud: withAppleKeyInVault(emptyCloud()) });
    const sent = [];
    const runner = async (cmd, args, options) => {
      if (cmd !== "az" || !restPost(args, "appRoleAssignments")) return context.fake.runner(cmd, args, options);
      sent.push(JSON.stringify([args, options?.input]));
      if (sent.length === 1) {
        if (!stops) await context.fake.runner(cmd, args, options);
        throw Object.assign(new Error(`az rest failed: ${stderr}`), { stderr });
      }
      return context.fake.runner(cmd, args, options);
    };
    if (!stops) return context.go({}, { runner });
    await assert.rejects(context.go({}, { runner }), /may or may not have been made\. Check before/);
    assert.equal(sent.length, 1);
  });
}

for (const [status, added] of [[503, 0], [408, 0], [429, 0], [403, 0], [400, 1], [401, 1]]) {
  test(`invalid_client with HTTP ${status} ${added ? "replaces" : "doesn't replace"} the admin app's secret`, async (t) => {
    const { cloud, admin } = spikeTenant(withAppleKeyInVault(emptyCloud()));
    const context = setup(t, { cloud });
    await context.go();
    const before = admin.passwordCredentials.length;
    let answered = false;
    const fetch = async (url, options) => {
      if (answered || !String(url).includes("/oauth2/v2.0/token")) return context.fake.fetch(url, options);
      answered = true;
      return new Response(JSON.stringify({ error: "invalid_client" }), { status });
    };
    const run = context.go({}, { fetch });
    if (added) await run;
    else await assert.rejects(run, /login\.microsoftonline\.com/);
    assert.equal(admin.passwordCredentials.length, before + added);
  });
}
