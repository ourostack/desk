#!/usr/bin/env node
// Builds an Ouro tenant's sign-in pieces and their Azure resources from scratch,
// and reconciles them on every rerun; records every non-secret id in
// hosted/infra/identity-<env>.json, which provision.sh reads.
//
//   node hosted/infra/provision-identity.mjs --env test|prod [--dry-run]
//       creates or reconciles, each step reading first: the tenant (named in the
//       record, or the first free candidate), the accounts storage account, the
//       gateway identity id-ouro-desk-hosted and the checks identity
//       id-ouro-identity-checks with their roles, the gateway app registration
//       ouro-desk-hosted with its 12-month client secret (written to Key Vault
//       through stdin), the ouro-identity-automation app, email one-time codes,
//       the Apple provider (outcome A; outcome B stops with the admin-center
//       steps), the user flow, and the GitHub environment `identity`.
//   ... --apple-key-file <p8> --apple-key-slot a|b [--apple-key-id <id>] [--keep-file]
//       imports an Apple key into Key Vault through stdin, tagged with its Key ID
//       (from AuthKey_<id>.p8, or --apple-key-id) and fingerprint, which clears
//       any `revoked` tag on that slot; records the Key ID in identity-<env>.json;
//       and deletes the file once Key Vault returns the same bytes (unless --keep-file).
//   ... --seed-ari            reconciles, then creates Ari's account and binding and records his accountId
//   ... --invite-ari [--browser-context <name>]
//       issues an invite for the recorded account: 24 hours in prod, written to
//       ~/.ouro/invite-prod.url (0600) and opened through the CDP opener
//       (DESK_CDP_OPENER) in the named browser context, never printed; 7 days in
//       test, printed.
//   ... --copy-app-secrets    (test) copies the GitHub App's four secrets from production to staging
//   ... --clear-app-secrets   (test) writes `unset` over staging's four GitHub App secrets
//   ... --migrate client-key  copies desk-signing-key into desk-client-key and sets DESK_CLIENT_KEY
//   ... --rotate signing-key  (test) rotates the signing key with a 30-day overlap
//   ... --rotate signing-key --emergency
//       (prod or test) for a signing key that may have leaked: new random signing and client keys, no previous key;
//       every client registers and signs in again
//   ... --rotate entra-secret  adds a 12-month gateway client secret, writes it to Key Vault through stdin tagged
//       key-id=<new> previous-key-id=<old>, restarts the app, and deletes the old credential only once the gateway's
//       startup line logs the new secret's fingerprint; a rerun finishes a rotation the gateway hadn't confirmed yet
//       Run it once at a time: each run's credential has its own display name and the run touches only that one.
//
// Secrets move only inside this process: read with `--query value -o tsv`,
// trimmed of az's one trailing newline, and written through a child's stdin or
// through a whole-app document (app-yaml.mjs) in a 0600 file. No secret is ever
// an argument or printed; logs carry fingerprints only. Every call to az, gh,
// the probe or the CDP opener goes through `runner`, so tests replace it.
//
// az must be signed in to the Azure subscription and, for the Graph steps, have
// the env's tenant as its current account (the script checks and says how).
// az's delegated Graph token makes the app registrations, service principals,
// role grants and consents. It can't reach the Apple provider, the user flow or
// the email one-time-code policy (spike, 2026-10-11: no consentable scope), so
// those go through the tenant's ouro-identity-admin app with an app-only token
// (admin-graph.mjs), whose secret this script keeps in the macOS keychain.
import { chmodSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { fingerprint } from "../src/auth/seal.js";
import { defaultRunner, trimOneNewline } from "./runner.mjs";
import { issueInvite, seed } from "../src/accounts/invites.js";
import { buildAppYaml, checkWritten, isKeyVaultFillFailure, keyVaultFillFailure, writeAppYaml } from "./app-yaml.mjs";
import { ADMIN_APP_NAME, ADMIN_ROLES, adminKeychainService, azFailure, createAdminGraph, MAY_HAVE_WORKED, mayHaveWorked, readAdminSecret, storeAdminSecret } from "./admin-graph.mjs";
import {
  APPS_RESOURCE_GROUP,
  ARI,
  AUTOMATION_APP_NAME,
  CHECKS_IDENTITY,
  CHECKS_SUBJECT,
  ENVIRONMENTS,
  FEDERATED_AUDIENCE,
  GATEWAY_APP_NAME,
  GITHUB_ISSUER,
  GITHUB_REPO,
  IDENTITY_ENVIRONMENT,
  IDENTITY_RESOURCE_GROUP,
  LOCATION,
  PROD_PULL_IDENTITY,
  SUBSCRIPTION,
  VAULT,
  APPLE_RENEWED_TAG,
  FINGERPRINT_TAG,
  KEY_ID_TAG,
  PREVIOUS_KEY_ID_TAG,
  appleActiveSecretName,
  appleCertificateData,
  appleKeyProblem,
  isRevoked,
  appleActiveSetArgs,
  appleKeySecretName,
  entraSecretName,
  environment,
  loadRecord,
  saveRecord,
} from "./identity-record.mjs";
import {
  CLIENT_KEY_MIGRATION,
  checkClientKeyLine,
  checkCopySource,
  checkEmergencyLine,
  emergencyChanges,
  checkReadBack,
  checkRotatedLine,
  newestKeysLine,
  refuseRotation,
  rotationChanges,
  secretFromAz,
} from "./signing-keys.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUB = ["--subscription", SUBSCRIPTION];
const GRAPH = "https://graph.microsoft.com/v1.0/";
const CIAM_API = "2023-05-17-preview";
const GRAPH_APP = "00000003-0000-0000-c000-000000000000";
// The automation app's Graph roles in its tenant, by name; their ids are read from Graph's service principal.
// IdentityProvider.ReadWrite.All lets the identity-checks workflow renew the Apple provider. Application.Read.All lets
// it read the gateway app's passwordCredentials[].endDateTime (Task 7): it is the least-privileged application
// permission Microsoft documents for GET /applications/{id}. The only narrower-scoped one,
// Application.ReadWrite.OwnedBy with the automation app as the gateway app's owner, would also let it add credentials
// to the gateway app, which is worse than reading every app registration in this tenant.
const AUTOMATION_ROLES = ["IdentityProvider.ReadWrite.All", "Application.Read.All"];
// Graph's delegated openid and profile, which the gateway app requests.
const OPENID = "37f7f235-527c-4136-accd-4a02d197296e";
const PROFILE = "14dad69e-099b-42c9-810b-d002981feec1";
const APPLE_TYPE = "#microsoft.graph.appleManagedIdentityProvider";
const EMAIL_OTP_PROVIDER = "EmailOtpSignup-OAUTH";
const FLOW_IDPS = "microsoft.graph.externalUsersSelfServiceSignUpEventsFlow/onAuthenticationMethodLoadStart/microsoft.graph.onAuthenticationMethodLoadStartExternalUsersSelfServiceSignUp/identityProviders";
const APP_SECRETS = ["desk-app-id", "desk-app-client-id", "desk-app-client-secret", "desk-app-key"];
const PROD_APP = ENVIRONMENTS.prod.app;
const STAGING_APP = ENVIRONMENTS.test.app;
const CHECKS_FEDERATED_NAME = "github-identity-environment";
const POLL_MS = 15_000;
// A user flow refuses a new service principal's app id for about 30 seconds (spike Step 3); allow three minutes.
const SP_LAG_TRIES = 18;
const SP_LAG_MS = 10_000;
const SP_LAG = /application id .*invalid/i;
// The admin app's keychain secret lasts 90 days, as the spike's did; a refused one is replaced on the next run.
const ADMIN_SECRET_DAYS = 90;
const DAY_MS = 24 * 3600 * 1000;
// Graph's directory reads lag its writes by seconds.
const GRAPH_LAG_TRIES = 12;
const GRAPH_LAG_MS = 5_000;
// A role assignment takes minutes to reach a data plane (Key Vault, Table Storage).
const PROPAGATION_TRIES = 20;
const FORBIDDEN = /Forbidden|AuthorizationFailed|AuthorizationPermissionMismatch|HTTP 403|\(403\)/i;

// Ends a run on purpose, with what the operator does next.
export class Stop extends Error {}

const placeholder = (what) => `<${what} once created>`;
const isPlaceholder = (arg) => typeof arg === "string" && /^<.* once created>$/.test(arg);
// An argument or a JSON body that still names something that doesn't exist yet.
const namesPlaceholder = (text) => typeof text === "string" && /<[^<>]* once created>/.test(text);
const isNotFound = (error) => /ResourceNotFound|NotFound|Not Found|not found|could not be found|does not exist|HTTP 404|\(404\)/i.test(`${error?.stderr ?? ""} ${error?.message ?? ""}`);

// --- Reading -----------------------------------------------------------------------------------------------------

async function out(ctx, cmd, args, options) {
  return (await ctx.runner(cmd, args, options)).stdout ?? "";
}
async function azJson(ctx, args) {
  const text = (await out(ctx, "az", args)).trim();
  return text ? JSON.parse(text) : null;
}
async function maybe(read) {
  try {
    return await read();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
const lines = (text) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const graphGet = (ctx, path) => azJson(ctx, ["rest", "--method", "get", "--url", `${GRAPH}${path}`]);
// Graph through az's delegated token: app registrations, service principals, role grants and consents only.
const graphCall = (method, path, body, { secret = false } = {}) => ({
  cmd: "az",
  args: ["rest", "--method", method, "--url", `${GRAPH}${path}`, "--headers", "Content-Type=application/json", "--body", "@/dev/stdin"],
  input: body === undefined ? undefined : JSON.stringify(body),
  secret,
});

// Graph through the admin app's app-only token (admin-graph.mjs), for what az's token can't reach. `input` is the JSON
// body; a secret one is shown as *** in a dry run.
const appCall = (method, path, body, { secret = false, ...extra } = {}) => ({
  cmd: "graph",
  args: [method.toUpperCase(), `${GRAPH}${path}`],
  input: body === undefined ? undefined : JSON.stringify(body),
  secret,
  ...extra,
});
const appGet = async (ctx, path) => ctx.adminGraph.call("GET", `${GRAPH}${path}`);

// The name check takes its body through stdin, like every other az rest call here.
async function nameAvailable(ctx, name) {
  const result = JSON.parse(
    (await out(ctx, "az", ["rest", "--method", "post", "--url", `https://management.azure.com/subscriptions/${SUBSCRIPTION}/providers/Microsoft.AzureActiveDirectory/checkNameAvailability?api-version=${CIAM_API}`, "--headers", "Content-Type=application/json", "--body", "@/dev/stdin"], { input: JSON.stringify({ name, countryCode: "US" }) })) || "{}",
  );
  return result.nameAvailable === true;
}

async function findTenant(ctx) {
  const { record, settings } = ctx;
  if (record.tenant?.id) return record.tenant;
  const named = record.tenant?.name;
  const candidates = [...new Set([...(named ? [named] : []), ...settings.tenantCandidates])];
  for (const name of candidates) {
    const shown = await maybe(() =>
      azJson(ctx, ["resource", "show", "-g", IDENTITY_RESOURCE_GROUP, "--namespace", "Microsoft.AzureActiveDirectory", "--resource-type", "ciamDirectories", "-n", name, "--api-version", CIAM_API, "--query", "{tenantId: properties.tenantId, domainName: properties.domainName}", "-o", "json", ...SUB]),
    );
    if (shown) return shown.tenantId ? { name, subdomain: name, id: shown.tenantId, domain: shown.domainName ?? `${name}.onmicrosoft.com` } : { name, pending: true };
    if (await nameAvailable(ctx, name)) return { name, create: true };
    ctx.log(`Tenant name ${name} is taken; trying the next candidate.`);
  }
  return { missing: true, candidates };
}

// A slow replica can miss an object this run already saw, not just one it created.
async function untilVisible(ctx, read, expected, what, check = "Check it in the Entra admin center before running this again.") {
  let found = await read();
  for (let attempt = 0; !found && expected && attempt < GRAPH_LAG_TRIES; attempt += 1) {
    await ctx.sleep(GRAPH_LAG_MS);
    found = await read();
  }
  if (!found && expected) throw new Error(`${what}: Graph doesn't show it yet. ${check}`);
  return found;
}

async function readApp(ctx, displayName, previous) {
  const known = previous ?? ctx.created.apps[displayName];
  const knownId = known?.appId;
  const check = `Run setup again only when this lists just ${knownId ?? "the new app"}: az ad app list --display-name ${displayName} --query "[].appId"`;
  const list = async () => {
    const apps = (await azJson(ctx, ["ad", "app", "list", "--display-name", displayName, "--query", "[].{appId: appId, id: id, redirects: web.redirectUris, tokenVersion: api.requestedAccessTokenVersion, passwords: length(passwordCredentials), access: requiredResourceAccess}", "-o", "json"])) ?? [];
    if (apps.length > 1) throw new Error(`There are ${apps.length} app registrations named ${displayName}. ${known ? check : "Check which registration to keep before running this again."}`);
    if (apps[0] && knownId && apps[0].appId !== knownId) {
      throw new Error(`Graph now lists ${displayName} with a different app ID (${apps[0].appId}). ${check}`);
    }
    return apps[0] ?? null;
  };
  let app = await untilVisible(ctx, list, known, `App registration ${displayName}`, check);
  if (!app) return null;
  const requested = [
    ...(ctx.created.permissions.get(app.appId) ?? []),
    ...(previous?.access ?? []).filter(({ resourceAppId }) => resourceAppId === GRAPH_APP).flatMap(({ resourceAccess }) => resourceAccess ?? []),
  ];
  let passwords = Math.max(previous?.passwords ?? 0, displayName === GATEWAY_APP_NAME ? ctx.created.gatewayPasswords : 0);
  const complete = (item) => {
    if (!item) return false;
    passwords = Math.max(passwords, item.passwords ?? 0);
    return (item.passwords ?? 0) >= passwords && requested.every(({ id, type }) => hasAccess(item, GRAPH_APP, id, type));
  };
  if (!complete(app)) {
    app = await untilVisible(ctx, async () => {
      const current = await list();
      return complete(current) ? current : null;
    }, true, `The credentials and permissions of ${displayName}`);
  }
  const readSp = async () => lines(await out(ctx, "az", ["ad", "sp", "list", "--filter", `appId eq '${app.appId}'`, "--query", "[].id", "-o", "tsv"]))[0] ?? null;
  const servicePrincipalId = await untilVisible(ctx, readSp, previous?.servicePrincipalId || ctx.created.servicePrincipals.has(app.appId), `The service principal of ${displayName}`);
  return { ...app, servicePrincipalId };
}

// The signed-in operator's object id in the Azure tenant that holds the subscription, from the oid claim of an
// ARM token az issues for it. Graph can't be used: az's current account is the Ouro tenant during a run, and the
// workforce tenant may block Graph. The token stays in memory and is never logged.
async function operator(ctx) {
  if (ctx.operator) return ctx.operator;
  const token = (await out(ctx, "az", ["account", "get-access-token", ...SUB, "--query", "accessToken", "-o", "tsv"])).trim();
  let claims = null;
  try {
    claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    claims = null;
  }
  if (!claims?.oid) throw new Error("Could not read the signed-in operator's object id from az's token for the subscription; sign az in to it (az login) and run this again.");
  ctx.operator = { oid: claims.oid };
  return ctx.operator;
}

// Gives the signed-in operator a data role the run needs (review I3): Key Vault Secrets Officer on the vault, and
// Storage Table Data Contributor on this env's accounts storage for seeding. Returns false in a dry run when the
// role is missing, so the caller knows it can't read that data plane yet.
async function ensureOperatorRole(ctx, role, scope) {
  const { oid } = await operator(ctx);
  if (hasRole(await rolesAt(ctx, scope), oid, role)) return true;
  const args = ["role", "assignment", "create", "--assignee-object-id", oid, "--assignee-principal-type", "User", "--role", role, "--scope", scope, "--output", "none", ...SUB];
  if (ctx.dryRun) {
    ctx.log(`==> operator access: ${role} on ${scope.split("/").at(-1)}`);
    ctx.log(`    would run: az ${args.join(" ")}`);
    return false;
  }
  ctx.log(`Granting the signed-in operator ${role} on ${scope.split("/").at(-1)}.`);
  await out(ctx, "az", args);
  return true;
}

// Runs `action`, retrying while a new role assignment hasn't reached the data plane yet.
async function propagated(ctx, action, what, retry = (error) => FORBIDDEN.test(`${error?.stderr ?? ""} ${error?.message ?? ""}`)) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (!retry(error) || attempt >= PROPAGATION_TRIES) throw error;
      if (attempt === 0) ctx.log(`${what} is refused while a new role assignment takes effect; retrying for up to ${(PROPAGATION_TRIES * POLL_MS) / 60_000} minutes.`);
      await ctx.sleep(POLL_MS);
    }
  }
}

// A write can create a new version. Only an actual access refusal is safe to retry.
const vaultForbidden = (error) => azFailure(error) === "refused" &&
  (error.status === 403 || /^(?:ERROR: )?(?:\(?(?:Forbidden|AuthorizationFailed)\b|HTTP(?:\/[\d.]+)? 403\b)/im.test(error.stderr ?? ""));
const writeVault = (ctx, action) => propagated(ctx, action, "Writing to Key Vault", vaultForbidden);

async function readIdentity(ctx, name) {
  const identity = await maybe(() => azJson(ctx, ["identity", "show", "-n", name, "-g", IDENTITY_RESOURCE_GROUP, "--query", "{id: id, clientId: clientId, principalId: principalId, tenantId: tenantId}", "-o", "json", ...SUB]));
  return identity ? { name, ...identity } : null;
}

async function rolesAt(ctx, scope) {
  if (!scope || isPlaceholder(scope)) return [];
  return (await azJson(ctx, ["role", "assignment", "list", "--scope", scope, "--query", "[].{principalId: principalId, roleDefinitionName: roleDefinitionName}", "-o", "json", ...SUB])) ?? [];
}

// Microsoft Graph's own service principal in the tenant, with its application roles' ids by name.
async function graphServicePrincipal(ctx, previous) {
  const read = async () => (await graphGet(ctx, `servicePrincipals?$filter=appId%20eq%20'${GRAPH_APP}'&$select=id,appRoles`))?.value?.[0];
  const found = await untilVisible(ctx, read, previous, "Microsoft Graph's service principal");
  if (!found?.id) throw new Error("Microsoft Graph's service principal wasn't listed in this tenant; Graph roles can't be granted.");
  return { id: found.id, roles: Object.fromEntries((found.appRoles ?? []).filter(({ allowedMemberTypes }) => !allowedMemberTypes || allowedMemberTypes.includes("Application")).map(({ id, value }) => [value, id])) };
}

// The Graph application roles a service principal holds, as appRoleAssignments (az's token can read and grant these).
async function appRolesOf(ctx, servicePrincipalId, previous = []) {
  if (!servicePrincipalId) return [];
  const granted = previous.concat(ctx.created.roles.filter((role) => role.principalId === servicePrincipalId).map(({ appRoleId }) => appRoleId));
  const read = async () => {
    const held = ((await graphGet(ctx, `servicePrincipals/${servicePrincipalId}/appRoleAssignments`))?.value ?? []).map(({ appRoleId }) => appRoleId);
    return granted.every((id) => held.includes(id)) ? held : null;
  };
  return untilVisible(ctx, read, granted.length > 0, "A Graph role");
}

// The tenant-wide consent to Graph's delegated scopes for a client, or null.
const grantScopes = (grant) => (grant?.scope ?? "").split(" ").filter(Boolean);
async function graphGrant(ctx, clientId, resourceId, expected) {
  const grants = (await graphGet(ctx, `oauth2PermissionGrants?$filter=clientId%20eq%20'${clientId}'`))?.value ?? [];
  const matching = grants.find((grant) => grant.consentType === "AllPrincipals" && grant.resourceId === resourceId);
  if (!matching) return null;
  const scopes = grantScopes(matching);
  return expected.every((scope) => scopes.includes(scope)) ? matching : null;
}

// Whether this run can call Graph as the admin app: "ready" (ctx.adminGraph is set), "no-app", "no-secret" (none in the
// keychain), "no-roles" (a role isn't granted yet) or "refused" (Entra refuses the keychain's secret: expired or
// replaced). The secret never leaves this process.
async function adminAccess(ctx, state) {
  const app = state.adminApp;
  if (!app?.servicePrincipalId) return "no-app";
  if (ctx.adminGraph?.appId === app.appId) return "ready";
  const secret = await readAdminSecret({ runner: ctx.runner, tenantId: state.tenant.id, appId: app.appId });
  if (!secret) return "no-secret";
  if (ADMIN_ROLES.some((name) => !app.appRoles.includes(state.graphSp.roles[name]))) return "no-roles";
  const graph = createAdminGraph({ tenantId: state.tenant.id, appId: app.appId, secret, fetch: ctx.fetch, sleep: ctx.sleep, freshSecret: () => ctx.created.adminSecret, freshRoles: () => ctx.created.adminRoles });
  try {
    await graph.token();
  } catch (error) {
    // Only a clear refusal shows that the secret is bad.
    if (mayHaveWorked(error)) throw error;
    // This run made the secret and waited for it: minting another would only leave this one behind (round 2, m1).
    if (error.code === "invalid_client" && [400, 401].includes(error.status)) {
      if (ctx.created.adminSecret) throw new Error(`The ${ADMIN_APP_NAME} app's new secret is still refused; run this again in a few minutes. It stays in the keychain as ${adminKeychainService(state.tenant.id)}.`);
      ctx.log(`The ${ADMIN_APP_NAME} app's secret in the keychain (${adminKeychainService(state.tenant.id)}) is refused: expired or replaced.`);
      return "refused";
    }
    throw error;
  }
  ctx.adminGraph = graph;
  return "ready";
}

export async function readState(ctx, previous = {}) {
  const { env, settings } = ctx;
  const state = {};
  state.tenant = await findTenant(ctx);
  state.vaultId = ctx.vaultId ?? (await vaultId(ctx));
  if (ctx.vaultReadable === false) {
    // A dry run before the operator holds a Key Vault data role: every vault secret is planned as missing.
    state.vaultSecrets = [];
  } else {
    state.vaultSecrets = lines(await propagated(ctx, () => out(ctx, "az", ["keyvault", "secret", "list", "--vault-name", VAULT, "--query", "[].name", "-o", "tsv", ...SUB]), "Reading Key Vault"));
    const name = entraSecretName(env);
    if ((ctx.created.gatewayPasswords || previous.vaultSecrets?.includes(name)) && !state.vaultSecrets.includes(name)) {
      throw new Error(`Key Vault no longer lists ${name}. Check the stored credential before running this again: az keyvault secret show --vault-name ${VAULT} --name ${name} --query tags`);
    }
  }
  const storage = await maybe(() => azJson(ctx, ["storage", "account", "show", "-n", settings.storage, "-g", IDENTITY_RESOURCE_GROUP, "--query", "{id: id, endpoint: primaryEndpoints.table, sharedKey: allowSharedKeyAccess, tls: minimumTlsVersion}", "-o", "json", ...SUB]));
  state.storage = storage ? { account: settings.storage, id: storage.id, endpoint: storage.endpoint.replace(/\/+$/, ""), sharedKey: storage.sharedKey, tls: storage.tls } : null;
  state.gatewayIdentity = await readIdentity(ctx, settings.gatewayIdentity);
  state.checksIdentity = await readIdentity(ctx, CHECKS_IDENTITY);
  state.containerApps = {};
  // The checks identity reads this env's app only, so a test run writes nothing on production's app (review m2).
  for (const app of [settings.app]) {
    state.containerApps[app] = (await maybe(() => out(ctx, "az", ["containerapp", "show", "-n", app, "-g", APPS_RESOURCE_GROUP, "--query", "id", "-o", "tsv", ...SUB])))?.trim() || null;
  }
  state.entraSecretScope = `${state.vaultId}/secrets/${entraSecretName(env)}`;
  state.roles = {
    entraSecret: await rolesAt(ctx, state.vaultSecrets.includes(entraSecretName(env)) ? state.entraSecretScope : null),
    storage: await rolesAt(ctx, state.storage?.id),
    checksSecrets: Object.fromEntries(await Promise.all(checksAppleSecretRoles(env).map(([name]) => name).filter((name) => state.vaultSecrets.includes(name)).map(async (name) => [name, await rolesAt(ctx, `${state.vaultId}/secrets/${name}`)]))),
    apps: Object.fromEntries(await Promise.all(Object.entries(state.containerApps).map(async ([app, id]) => [app, await rolesAt(ctx, id)]))),
  };
  if (state.checksIdentity) {
    state.checksIdentity.subjects = lines(await out(ctx, "az", ["identity", "federated-credential", "list", "--identity-name", CHECKS_IDENTITY, "-g", IDENTITY_RESOURCE_GROUP, "--query", "[].subject", "-o", "tsv", ...SUB]));
  }

  // GitHub's environment, its branch policy and variables.
  state.github = { environment: Boolean(await maybe(() => out(ctx, "gh", ["api", `repos/${GITHUB_REPO}/environments/${IDENTITY_ENVIRONMENT}`]))) };
  state.github.branches = state.github.environment ? JSON.parse((await out(ctx, "gh", ["api", `repos/${GITHUB_REPO}/environments/${IDENTITY_ENVIRONMENT}/deployment-branch-policies`, "--jq", "[.branch_policies[].name]"])) || "[]") : [];
  // Listing variables of an environment that doesn't exist answers 404 (review I4).
  state.github.variables = !state.github.environment ? {} : Object.fromEntries(((await azJsonGh(ctx, ["variable", "list", "--env", IDENTITY_ENVIRONMENT, "-R", GITHUB_REPO, "--json", "name,value"])) ?? []).map(({ name, value }) => [name, value]));

  // Graph, in the env's tenant only.
  if (!state.tenant.id) return state;
  const signedIn = (await out(ctx, "az", ["account", "show", "--query", "tenantId", "-o", "tsv"])).trim();
  if (signedIn !== state.tenant.id) {
    throw new Error(`az's current account is in tenant ${signedIn || "(none)"}, not ${state.tenant.name} (${state.tenant.id}). Run: az login --tenant ${state.tenant.id} --allow-no-subscriptions, then az account set --subscription ${state.tenant.id}, and run this again.`);
  }
  state.graph = true;
  ctx.tenantId = state.tenant.id;
  state.graphSp = await graphServicePrincipal(ctx, previous.graphSp);
  state.gatewayApp = await readApp(ctx, GATEWAY_APP_NAME, previous.gatewayApp);
  if (state.gatewayApp?.servicePrincipalId) {
    const expected = [...grantScopes(previous.gatewayGrant), ...ctx.created.grantScopes];
    const readGrant = () => graphGrant(ctx, state.gatewayApp.servicePrincipalId, state.graphSp.id, expected);
    state.gatewayGrant = await untilVisible(ctx, readGrant, previous.gatewayGrant || expected.length, "The gateway app's consent");
  }
  state.automationApp = await readApp(ctx, AUTOMATION_APP_NAME, previous.automationApp);
  if (state.automationApp) {
    const hadSubject = previous.automationApp?.subjects.includes(CHECKS_SUBJECT);
    const readSubjects = async () => {
      const subjects = lines(await out(ctx, "az", ["ad", "app", "federated-credential", "list", "--id", state.automationApp.appId, "--query", "[].subject", "-o", "tsv"]));
      return !hadSubject || subjects.includes(CHECKS_SUBJECT) ? subjects : null;
    };
    state.automationApp.subjects = await untilVisible(ctx, readSubjects, hadSubject, "The automation app's federated credential");
    state.automationApp.appRoles = await appRolesOf(ctx, state.automationApp.servicePrincipalId, previous.automationApp?.appRoles);
  }
  state.adminApp = await readApp(ctx, ADMIN_APP_NAME, previous.adminApp);
  if (state.adminApp) state.adminApp.appRoles = await appRolesOf(ctx, state.adminApp.servicePrincipalId, previous.adminApp?.appRoles);
  state.adminAccess = await adminAccess(ctx, state);
  state.adminGraph = state.adminAccess === "ready";
  if (!state.adminGraph) return state;

  // What az's delegated token can't read, through the admin app.
  state.email = await appGet(ctx, "policies/authenticationMethodsPolicy/authenticationMethodConfigurations/email");
  // An external tenant names its Apple provider with a GUID (spike Step 5), so it is found by its type.
  const readApple = async () => ((await appGet(ctx, "identity/identityProviders"))?.value ?? []).find((provider) => provider["@odata.type"] === APPLE_TYPE) ?? null;
  state.apple = await untilVisible(ctx, readApple, previous.apple || ctx.created.apple, "The Apple provider");
  const flowName = settings.userFlowName;
  const readFlow = async () => {
    const flows = ((await appGet(ctx, "identity/authenticationEventsFlows"))?.value ?? []).filter(({ displayName }) => displayName === flowName);
    if (flows.length > 1) throw new Error(`There are ${flows.length} user flows named ${flowName}; keep one, delete the others, and run this again.`);
    return flows[0] ?? null;
  };
  const flow = await untilVisible(ctx, readFlow, previous.userFlow || ctx.created.flow, `User flow ${flowName}`);
  const linked = (path, key, expected, what) => {
    const seen = new Set(expected);
    return untilVisible(
      ctx,
      async () => {
        const ids = ((await appGet(ctx, `identity/authenticationEventsFlows/${flow.id}/${path}`))?.value ?? []).map((item) => item[key]);
        for (const id of ids) seen.add(id);
        return [...seen].every((id) => ids.includes(id)) ? ids : null;
      },
      expected.length > 0,
      `User flow ${flowName}'s ${what}`,
    );
  };
  state.userFlow = flow
    ? {
        id: flow.id,
        apps: await linked("conditions/applications/includeApplications", "appId", [...ctx.created.flowApps, ...(previous.userFlow?.apps ?? [])], "full list of linked apps"),
        idps: await linked(FLOW_IDPS, "id", [...ctx.created.flowIdps, ...(previous.userFlow?.idps ?? [])], "full list of identity providers"),
      }
    : null;
  return state;
}

async function azJsonGh(ctx, args) {
  const text = (await out(ctx, "gh", args)).trim();
  return text ? JSON.parse(text) : null;
}

// --- Planning ----------------------------------------------------------------------------------------------------

const call = (cmd, args, extra = {}) => ({ cmd, args, ...extra });
const az = (...args) => call("az", args.flat());
const callKey = ({ cmd, args, input }) => JSON.stringify([cmd, args, input]);

function hasRole(assignments, principalId, role) {
  return assignments.some((assignment) => assignment.principalId === principalId && assignment.roleDefinitionName === role);
}

// The Apple secrets the identity checks use, with the least role each needs: the renewal reads both key slots and
// writes the active-slot record and its date tag.
export const checksAppleSecretRoles = (env) => [
  [appleKeySecretName("a", env), "Key Vault Secrets User"],
  [appleKeySecretName("b", env), "Key Vault Secrets User"],
  [appleActiveSecretName(env), "Key Vault Secrets Officer"],
];

function roleStep(name, identity, identityLabel, role, scope, assignments) {
  if (identity && scope && !isPlaceholder(scope) && hasRole(assignments ?? [], identity.principalId, role)) return [];
  const principal = identity?.principalId ?? placeholder(`${identityLabel} principal id`);
  return [{ name, calls: [az("role", "assignment", "create", "--assignee-object-id", principal, "--assignee-principal-type", "ServicePrincipal", "--role", role, "--scope", scope, SUB)] }];
}

function hasAccess(app, resourceAppId, id, type) {
  return (app?.access ?? []).some((resource) => resource.resourceAppId === resourceAppId && (resource.resourceAccess ?? []).some((access) => access.id === id && access.type === type));
}

function requestPermissions(appId, ids, type) {
  return {
    ...az("ad", "app", "permission", "add", "--id", appId, "--api", GRAPH_APP, "--api-permissions", ...ids.map((id) => `${id}=${type}`)),
    permissions: { appId, entries: ids.map((id) => ({ id, type })) },
  };
}

const sameSet = (a = [], b = []) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

// Grants an app's service principal the Graph application roles it lacks, through appRoleAssignments with az's
// delegated token (AppRoleAssignment.ReadWrite.All), after adding any it doesn't request yet to its registration.
// az's `ad app permission admin-consent` would post to the portal's internal API instead of Graph, so it isn't used.
function roleSteps({ label, app, appId, roleNames, graphSp, extra = {} }) {
  const roleId = (name) => graphSp.roles[name] ?? placeholder(`Graph role ${name} id`);
  const ungranted = roleNames.filter((name) => !(app?.appRoles ?? []).includes(roleId(name)));
  if (!ungranted.length) return [];
  const unrequested = ungranted.filter((name) => !hasAccess(app, GRAPH_APP, roleId(name), "Role"));
  const spId = app?.servicePrincipalId ?? placeholder(`${label} service principal id`);
  const add = unrequested.length ? [requestPermissions(appId, unrequested.map(roleId), "Role")] : [];
  // A grant that exists already (a stale read planned it) is done, not an error.
  const grants = ungranted.map((name) => ({ ...graphCall("post", `servicePrincipals/${spId}/appRoleAssignments`, { principalId: spId, resourceId: graphSp.id, appRoleId: roleId(name) }), role: { principalId: spId, appRoleId: roleId(name) }, doneIf: /already exists/i }));
  // A service principal made seconds ago may be unknown to the replica that takes the grant.
  const retry = { pattern: /does not exist|Request_ResourceNotFound|NotFound|HTTP(?:\/[\d.]+)? 404|\(404\)/i, tries: GRAPH_LAG_TRIES, ms: GRAPH_LAG_MS, what: `Graph doesn't know the ${label}'s new service principal yet` };
  return [{ name: `${label} ${ungranted.join(", ")}`, retry, ...extra, calls: [...add, ...grants] }];
}

// The steps that would bring `state` to the env's target. Pure; `record` gives the Apple facts.
export function plan({ env, state, record = {}, now = Date.now() }) {
  const settings = environment(env);
  const steps = [];
  const tenant = state.tenant ?? {};
  if (tenant.create) {
    const body = { location: "United States", sku: { name: "Standard", tier: "A0" }, properties: { createTenantProperties: { displayName: settings.tenantDisplayName, countryCode: "US" } } };
    steps.push({
      name: "tenant",
      calls: [call("az", ["rest", "--method", "put", "--url", `https://management.azure.com/subscriptions/${SUBSCRIPTION}/resourceGroups/${IDENTITY_RESOURCE_GROUP}/providers/Microsoft.AzureActiveDirectory/ciamDirectories/${tenant.name}?api-version=${CIAM_API}`, "--headers", "Content-Type=application/json", "--body", "@/dev/stdin"], { input: JSON.stringify(body) })],
      stop: `Tenant ${tenant.name} is being created (up to 30 minutes). Once it shows a tenant id, sign az in to it (az login --tenant <id> --allow-no-subscriptions) and run this again.`,
    });
    return steps;
  }
  if (tenant.pending) return [{ name: "tenant", calls: [], stop: `Tenant ${tenant.name} is still being created; run this again once it has a tenant id.` }];
  if (tenant.missing) return [{ name: "tenant", calls: [], stop: `No tenant name is free among ${tenant.candidates.join(", ")}; add another candidate.` }];

  // Storage for the accounts store: Standard ZRS, no shared key, TLS 1.2.
  if (!state.storage) {
    steps.push({ name: "storage account", reread: true, calls: [az("storage", "account", "create", "-n", settings.storage, "-g", IDENTITY_RESOURCE_GROUP, "-l", LOCATION, "--sku", "Standard_ZRS", "--kind", "StorageV2", "--min-tls-version", "TLS1_2", "--allow-shared-key-access", "false", "--allow-blob-public-access", "false", "--https-only", "true", "--output", "none", SUB)] });
  } else if (state.storage.sharedKey !== false || state.storage.tls !== "TLS1_2") {
    steps.push({ name: "storage account settings", calls: [az("storage", "account", "update", "-n", settings.storage, "-g", IDENTITY_RESOURCE_GROUP, "--min-tls-version", "TLS1_2", "--allow-shared-key-access", "false", "--output", "none", SUB)] });
  }

  // The two managed identities.
  for (const [key, name] of [["gatewayIdentity", settings.gatewayIdentity], ["checksIdentity", CHECKS_IDENTITY]]) {
    if (!state[key]) steps.push({ name: `identity ${name}`, reread: true, calls: [az("identity", "create", "-n", name, "-g", IDENTITY_RESOURCE_GROUP, "-l", LOCATION, "--output", "none", SUB)] });
  }

  // The checks identity: its GitHub federated credential and roles.
  if (!(state.checksIdentity?.subjects ?? []).includes(CHECKS_SUBJECT)) {
    steps.push({ name: "checks identity federated credential", calls: [az("identity", "federated-credential", "create", "--name", CHECKS_FEDERATED_NAME, "--identity-name", CHECKS_IDENTITY, "-g", IDENTITY_RESOURCE_GROUP, "--issuer", GITHUB_ISSUER, "--subject", CHECKS_SUBJECT, "--audiences", FEDERATED_AUDIENCE, "--output", "none", SUB)] });
  }
  // Key Vault access per secret, only on the Apple secrets the checks read or write (gate finding 4): never the whole
  // vault, so the workflow's identity can't read another env's or another service's secrets. The Entra secret's role
  // follows its creation, below. A secret that doesn't exist yet gets its role on the run after it is made.
  for (const [name, role] of checksAppleSecretRoles(env)) {
    if ((state.vaultSecrets ?? []).includes(name)) steps.push(...roleStep(`checks identity: ${role} on ${name}`, state.checksIdentity, CHECKS_IDENTITY, role, `${state.vaultId}/secrets/${name}`, state.roles?.checksSecrets?.[name]));
  }
  for (const app of [settings.app]) {
    const id = state.containerApps?.[app];
    if (id) steps.push(...roleStep(`checks identity: Reader on ${app}`, state.checksIdentity, CHECKS_IDENTITY, "Reader", id, state.roles?.apps?.[app]));
  }
  // The gateway identity reads the accounts tables.
  steps.push(...roleStep("gateway identity: Storage Table Data Contributor", state.gatewayIdentity, settings.gatewayIdentity, "Storage Table Data Contributor", state.storage?.id ?? placeholder(`${settings.storage} id`), state.roles?.storage));

  // Everything below is in the tenant, through Graph.
  if (tenant.id && state.graph !== false) {
    const graphSp = state.graphSp ?? { id: placeholder("Graph service principal id"), roles: {} };

    // The admin app, first: the email code, Apple and the user flow below need its app-only token (spike Step 3).
    // Each step rereads, so nothing below runs before the admin app can sign in.
    const admin = state.adminApp;
    const adminAppId = admin?.appId ?? placeholder(`${ADMIN_APP_NAME} appId`);
    if (!admin) steps.push({ name: "admin app registration", reread: true, creates: { app: ADMIN_APP_NAME }, calls: [az("ad", "app", "create", "--display-name", ADMIN_APP_NAME, "--sign-in-audience", "AzureADMyOrg", "--query", "{appId: appId, id: id}", "-o", "json")] });
    if (!admin?.servicePrincipalId) steps.push({ name: "admin service principal", reread: true, creates: { servicePrincipal: adminAppId }, calls: [az("ad", "sp", "create", "--id", adminAppId, "--output", "none")] });
    steps.push(...roleSteps({ label: "admin app", app: admin, appId: adminAppId, roleNames: ADMIN_ROLES, graphSp, extra: { reread: true, adminRoles: true } }));
    if (["no-app", "no-secret", "refused", undefined].includes(state.adminAccess)) {
      const endDate = new Date(now + ADMIN_SECRET_DAYS * DAY_MS).toISOString().slice(0, 10);
      steps.push({
        name: "admin app secret in the keychain",
        reread: true,
        adminSecret: true,
        calls: [
          // A name no other run shares, so a failed run finds and deletes only its own credential.
          az("ad", "app", "credential", "reset", "--id", adminAppId, "--append", "--display-name", `provision-identity-${env}-${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")}`, "--end-date", endDate, "--query", "password", "-o", "tsv"),
          call("security", ["-i"], { input: "", secret: true }),
        ],
      });
    }

    const gateway = state.gatewayApp;
    const gatewayAppId = gateway?.appId ?? placeholder(`${GATEWAY_APP_NAME} appId`);
    const redirects = settings.publicUrls.map((url) => `${url}/oauth/entra/callback`);
    if (!gateway) {
      steps.push({ name: "gateway app registration", reread: true, creates: { app: GATEWAY_APP_NAME }, calls: [az("ad", "app", "create", "--display-name", GATEWAY_APP_NAME, "--sign-in-audience", "AzureADMyOrg", "--web-redirect-uris", ...redirects, "--query", "{appId: appId, id: id}", "-o", "json")] });
    } else if (!sameSet(gateway.redirects, redirects)) {
      steps.push({ name: "gateway app redirects", calls: [az("ad", "app", "update", "--id", gatewayAppId, "--web-redirect-uris", ...redirects)] });
    }
    if (gateway?.tokenVersion !== 2) steps.push({ name: "gateway app v2 tokens", calls: [az("ad", "app", "update", "--id", gatewayAppId, "--set", "api.requestedAccessTokenVersion=2")] });
    if (!gateway?.servicePrincipalId) steps.push({ name: "gateway service principal", reread: true, creates: { servicePrincipal: gatewayAppId }, calls: [az("ad", "sp", "create", "--id", gatewayAppId, "--output", "none")] });
    const missingScopes = [OPENID, PROFILE].filter((id) => !hasAccess(gateway, GRAPH_APP, id, "Scope"));
    if (missingScopes.length) {
      steps.push({ name: "gateway app requests openid and profile", calls: [requestPermissions(gatewayAppId, missingScopes, "Scope")] });
    }
    // Tenant-wide consent to openid and profile, as an oauth2PermissionGrant (az's DelegatedPermissionGrant.ReadWrite.All).
    // az's `ad app permission admin-consent` posts to the portal's internal API instead of Graph, so it isn't used.
    const consented = grantScopes(state.gatewayGrant);
    if (!consented.includes("openid") || !consented.includes("profile")) {
      const scopes = [...new Set([...consented, "openid", "profile"])];
      const scope = scopes.join(" ");
      const gatewaySpId = gateway?.servicePrincipalId ?? placeholder(`${GATEWAY_APP_NAME} service principal id`);
      steps.push({
        name: "gateway app consent to openid and profile",
        grantScopes: scopes,
        calls: [state.gatewayGrant ? graphCall("patch", `oauth2PermissionGrants/${state.gatewayGrant.id}`, { scope }) : graphCall("post", "oauth2PermissionGrants", { clientId: gatewaySpId, consentType: "AllPrincipals", resourceId: graphSp.id, scope })],
      });
    }
    // Its client secret: appended (an existing one keeps working), straight into Key Vault through stdin.
    if (!(state.vaultSecrets ?? []).includes(entraSecretName(env)) || !gateway?.passwords) {
      steps.push({
        name: "gateway client secret",
        gatewayPasswords: (gateway?.passwords ?? 0) + 1,
        calls: [
          az("ad", "app", "credential", "reset", "--id", gatewayAppId, "--append", "--display-name", `desk-gateway-${env}`, "--years", "1", "--query", "password", "-o", "tsv"),
          call("az", ["keyvault", "secret", "set", "--vault-name", VAULT, "--name", entraSecretName(env), "--file", "/dev/stdin", "--encoding", "utf-8", "--query", "id", "-o", "tsv", ...SUB], { input: "", secret: true }),
        ],
      });
    }
    steps.push(...roleStep("gateway identity: Key Vault Secrets User on its Entra secret", state.gatewayIdentity, settings.gatewayIdentity, "Key Vault Secrets User", state.entraSecretScope ?? `${state.vaultId}/secrets/${entraSecretName(env)}`, state.roles?.entraSecret));
    // The checks read the Entra secret's key-id tag, which az fetches with the value.
    steps.push(...roleStep("checks identity: Key Vault Secrets User on its env's Entra secret", state.checksIdentity, CHECKS_IDENTITY, "Key Vault Secrets User", state.entraSecretScope ?? `${state.vaultId}/secrets/${entraSecretName(env)}`, state.roles?.entraSecret));

    // The automation app the identity-checks workflow signs in to the tenant as.
    const automation = state.automationApp;
    const automationAppId = automation?.appId ?? placeholder(`${AUTOMATION_APP_NAME} appId`);
    if (!automation) steps.push({ name: "automation app registration", reread: true, creates: { app: AUTOMATION_APP_NAME }, calls: [az("ad", "app", "create", "--display-name", AUTOMATION_APP_NAME, "--sign-in-audience", "AzureADMyOrg", "--query", "{appId: appId, id: id}", "-o", "json")] });
    if (!automation?.servicePrincipalId) steps.push({ name: "automation service principal", reread: true, creates: { servicePrincipal: automationAppId }, calls: [az("ad", "sp", "create", "--id", automationAppId, "--output", "none")] });
    if (!(automation?.subjects ?? []).includes(CHECKS_SUBJECT)) {
      steps.push({ name: "automation federated credential", calls: [call("az", ["ad", "app", "federated-credential", "create", "--id", automationAppId, "--parameters", "@/dev/stdin"], { input: JSON.stringify({ name: CHECKS_FEDERATED_NAME, issuer: GITHUB_ISSUER, subject: CHECKS_SUBJECT, audiences: [FEDERATED_AUDIENCE] }) })] });
    }
    steps.push(...roleSteps({ label: "automation app", app: automation, appId: automationAppId, roleNames: AUTOMATION_ROLES, graphSp }));

    // Until the admin app can sign in, the email code, the Apple provider and the user flow can't be read, so they are
    // unknown, not missing: planning them as missing would print outcome B's admin-center steps for an Apple provider
    // that may exist (round 2, m2). A real run never gets here, because each admin step above rereads first.
    if (!state.adminGraph) {
      steps.push({ name: `email code, Apple provider and user flow: unknown until the ${ADMIN_APP_NAME} app can sign in`, calls: [] });
    } else {
      // Email one-time codes for external users.
      if (state.email?.state !== "enabled" || state.email?.allowExternalIdToUseEmailOtp !== "enabled") {
        steps.push({ name: "email one-time code", calls: [appCall("patch", "policies/authenticationMethodsPolicy/authenticationMethodConfigurations/email", { "@odata.type": "#microsoft.graph.emailAuthenticationMethodConfiguration", state: "enabled", allowExternalIdToUseEmailOtp: "enabled" })] });
      }

      // Apple: Graph under outcome A, the admin center under outcome B. An Apple provider that exists, whoever made it, is
      // adopted (readState finds it by type), never made again.
      const apple = record.apple ?? {};
      if (!state.apple) {
        if (apple.outcome === "A") {
          steps.push({
            name: "Apple provider",
            reread: true,
            appleProvider: true,
            calls: [
              az("keyvault", "secret", "show", "--vault-name", VAULT, "--name", appleKeySecretName("a", env), "--query", "value", "-o", "tsv", SUB),
              appCall("post", "identity/identityProviders", { "@odata.type": APPLE_TYPE, displayName: "Sign in with Apple", developerId: apple.developerId, serviceId: apple.serviceId, keyId: apple.keyIds?.a, certificateData: "***" }, { secret: true }),
              // After Graph accepts the POST: the slot sent and when, which the daily Apple age check reads (Task 7).
              call("az", appleActiveSetArgs(env, "<time of the POST>"), { input: "<slot sent>" }),
            ],
          });
        } else {
          steps.push({ name: "Apple provider", calls: [], stop: adminCenterText({ env, tenant, apple }) });
          return steps;
        }
      }

      // The user flow: email code and Apple, used by the gateway app.
      const appleId = state.apple?.id ?? placeholder("Apple provider id");
      const flow = state.userFlow;
      if (!flow) {
        steps.push({
          name: "user flow",
          reread: true,
          creates: { flow: true, flowIdp: appleId },
          calls: [
            appCall("post", "identity/authenticationEventsFlows", {
              "@odata.type": "#microsoft.graph.externalUsersSelfServiceSignUpEventsFlow",
              displayName: settings.userFlowName,
              onInteractiveAuthFlowStart: { "@odata.type": "#microsoft.graph.onInteractiveAuthFlowStartExternalUsersSelfServiceSignUp", isSignUpAllowed: true },
              onAuthenticationMethodLoadStart: { "@odata.type": "#microsoft.graph.onAuthenticationMethodLoadStartExternalUsersSelfServiceSignUp", identityProviders: [{ id: EMAIL_OTP_PROVIDER }, { id: appleId }] },
              onUserCreateStart: { "@odata.type": "#microsoft.graph.onUserCreateStartExternalUsersSelfServiceSignUp", userTypeToCreate: "member" },
            }),
          ],
        });
      }
      const flowId = flow?.id ?? placeholder("user flow id");
      if (flow && !flow.idps.includes(appleId)) {
        steps.push({ name: "user flow: Apple", creates: { flowIdp: appleId }, calls: [appCall("post", `identity/authenticationEventsFlows/${flowId}/${FLOW_IDPS}/$ref`, { "@odata.id": `${GRAPH}identityProviders/${appleId}` })] });
      }
      if (!flow?.apps?.includes(gateway?.appId)) {
        // A service principal made moments ago is refused for about 30 seconds (spike Step 3), so this retries.
        steps.push({ name: "user flow: gateway app", creates: { flowApp: gatewayAppId }, retry: { pattern: SP_LAG, tries: SP_LAG_TRIES, ms: SP_LAG_MS, what: "The user flow refuses the gateway app's new service principal" }, calls: [appCall("post", `identity/authenticationEventsFlows/${flowId}/conditions/applications/includeApplications`, { "@odata.type": "#microsoft.graph.authenticationConditionApplication", appId: gatewayAppId })] });
      }
    }

    // The GitHub environment the identity-checks workflow runs in: main only, with variables naming the identities.
    const github = state.github ?? {};
    if (!github.environment) {
      steps.push({ name: "GitHub environment identity", calls: [call("gh", ["api", "-X", "PUT", `repos/${GITHUB_REPO}/environments/${IDENTITY_ENVIRONMENT}`, "--input", "-"], { input: JSON.stringify({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }) })] });
    }
    if (!(github.branches ?? []).includes("main")) {
      steps.push({ name: "GitHub environment: main only", calls: [call("gh", ["api", "-X", "POST", `repos/${GITHUB_REPO}/environments/${IDENTITY_ENVIRONMENT}/deployment-branch-policies`, "-f", "name=main", "-f", "type=branch"])] });
    }
    const variables = {
      AZURE_CHECKS_CLIENT_ID: state.checksIdentity?.clientId ?? placeholder(`${CHECKS_IDENTITY} client id`),
      AZURE_TENANT_ID: state.checksIdentity?.tenantId ?? placeholder(`${CHECKS_IDENTITY} tenant id`),
      AZURE_SUBSCRIPTION_ID: SUBSCRIPTION,
      [`OURO_TENANT_ID_${env.toUpperCase()}`]: tenant.id,
      [`OURO_AUTOMATION_CLIENT_ID_${env.toUpperCase()}`]: automationAppId,
    };
    for (const [name, value] of Object.entries(variables)) {
      if ((github.variables ?? {})[name] !== value) steps.push({ name: `GitHub variable ${name}`, calls: [call("gh", ["variable", "set", name, "--env", IDENTITY_ENVIRONMENT, "-R", GITHUB_REPO, "--body", value])] });
    }
  }
  return steps;
}

function adminCenterText({ env, tenant, apple }) {
  return [
    `The ${env} tenant ${tenant.name} has no Apple provider and Graph can't create it (outcome ${apple.outcome ?? "not recorded yet"}), so Ari adds it in the Entra admin center:`,
    `  1. Sign in to https://entra.microsoft.com as an admin of ${tenant.name} (${tenant.id}).`,
    "  2. External Identities > All identity providers > Apple (Add, or Edit if it exists).",
    `  3. Services ID ${apple.serviceId ?? "(see identity record)"}, Team ID ${apple.developerId ?? "(see identity record)"}, Key ID ${apple.keyIds?.a ?? "(see identity record)"}; upload that tenant's -a .p8.`,
    `  4. Run this again; the user flow and later steps continue.`,
  ].join("\n");
}

// --- Running -----------------------------------------------------------------------------------------------------

function describe(stepCall) {
  const input = stepCall.input === undefined ? "" : ` (stdin: ${stepCall.secret ? "***" : stepCall.input})`;
  return `${stepCall.cmd} ${stepCall.args.join(" ")}${input}`;
}

async function execCall(ctx, stepCall, input = stepCall.input) {
  if (stepCall.args.some(namesPlaceholder) || namesPlaceholder(input)) throw new Error(`Internal: ${stepCall.cmd} ${stepCall.args.slice(0, 3).join(" ")} still names an id that doesn't exist yet.`);
  if (stepCall.cmd === "graph") {
    if (!ctx.adminGraph) throw new Error(`Internal: ${stepCall.args.join(" ")} needs the ${ADMIN_APP_NAME} app, which can't sign in yet.`);
    const answer = await ctx.adminGraph.call(stepCall.args[0], stepCall.args[1], input);
    return answer === null ? "" : JSON.stringify(answer);
  }
  try {
    return await out(ctx, stepCall.cmd, stepCall.args, input === undefined ? undefined : { input });
  } catch (error) {
    if (stepCall.cmd !== "az" || !mayHaveWorked(error)) throw error;
    const { args } = stepCall;
    const option = (name) => args[args.indexOf(name) + 1];
    if (args[0] === "rest") error.message += `\n${new URL(option("--url")).host} didn't clearly answer. ${MAY_HAVE_WORKED}`;
    else if (args.slice(0, 3).join(" ") === "ad app create") {
      throw new Error(`The app registration may have been created. Check before running this again: az ad app list --display-name ${option("--display-name")}`);
    } else if (args.slice(0, 3).join(" ") === "ad sp create") {
      throw new Error(`The service principal may have been created. Check before running this again: az ad sp show --id ${option("--id")}`);
    } else if (args.slice(0, 4).join(" ") === "ad app credential reset") {
      throw new Error(`The credential ${option("--display-name")} may have been created. Check before running this again: az ad app credential list --id ${option("--id")}`);
    } else if (args[0] === "ad") error.message += `\n${MAY_HAVE_WORKED}`;
    throw error;
  }
}

// A propagation delay can be retried only if this attempt did not take effect.
async function withRetry(ctx, retry, stepCall) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await execCall(ctx, stepCall);
    } catch (error) {
      if (mayHaveWorked(error)) throw error;
      if (!retry || !retry.pattern.test(`${error?.message ?? ""} ${error?.stderr ?? ""}`) || attempt >= retry.tries) throw error;
      if (attempt === 0) ctx.log(`    ${retry.what}; retrying for up to ${Math.round((retry.tries * retry.ms) / 60_000)} minutes.`);
      await ctx.sleep(retry.ms);
    }
  }
}

// A timestamp alone can identify two runs. Only clean up a credential with this run's full name.
function namedReset(ctx, reset) {
  const args = [...reset.args];
  const appId = args[args.indexOf("--id") + 1];
  const index = args.indexOf("--display-name") + 1;
  const displayName = `${args[index]}-${randomBytes(12).toString("hex")}`;
  args[index] = displayName;
  const ownKeyIds = async () => lines(await out(ctx, "az", ["ad", "app", "credential", "list", "--id", appId, "--query", `[?displayName=='${displayName}'].keyId`, "-o", "tsv"]));
  return { appId, displayName, ownKeyIds, resetCall: { ...reset, args } };
}

async function execStep(ctx, step) {
  if (step.gatewayPasswords) {
    // The new password goes from az's stdout into Key Vault's stdin and nowhere else. If Key Vault refuses it,
    // the credential just added is deleted again, so reruns don't pile up credentials nobody holds (review m1).
    const { appId, displayName, ownKeyIds, resetCall } = namedReset(ctx, step.calls[0]);
    const password = secretFromAz(await execCall(ctx, resetCall), "The gateway's new client secret");
    ctx.created.gatewayPasswords = step.gatewayPasswords;
    // The Key Vault secret is tagged with the new credential's keyId, so the daily check judges the credential the
    // gateway uses, not the newest one on the app (Task 7 review I3). Graph may take a moment to list it.
    let added = await ownKeyIds();
    for (let attempt = 0; added.length !== 1 && attempt < GRAPH_LAG_TRIES; attempt += 1) {
      await ctx.sleep(GRAPH_LAG_MS);
      added = await ownKeyIds();
    }
    const setCall = { ...step.calls[1], args: [...step.calls[1].args] };
    if (added.length === 1) setCall.args.splice(setCall.args.indexOf("--query"), 0, "--tags", `${KEY_ID_TAG}=${added[0]}`);
    else ctx.log(`    could not tell which credential reset added (${added.length} new); ${entraSecretName(ctx.env)} is written untagged, and the daily check will alert until it is tagged.`);
    try {
      await writeVault(ctx, () => execCall(ctx, setCall, password));
    } catch (error) {
      if (mayHaveWorked(error)) {
        const name = entraSecretName(ctx.env);
        const check = added.length === 1
          ? `Check for key-id ${added[0]} before running this again: az keyvault secret show --vault-name ${VAULT} --name ${name} --query tags`
          : `The write was untagged, so the tags cannot identify which credential ${name} uses. Do not delete any. Check for ${displayName} with az ad app credential list --id ${appId} and verify the stored secret before running again.`;
        throw new Error(`Key Vault may have saved the secret, so the new credential is kept. ${check}`);
      }
      const own = await ownKeyIds();
      if (own.length === 1) {
        await out(ctx, "az", ["ad", "app", "credential", "delete", "--id", appId, "--key-id", own[0]]);
        ctx.log(`    removed the unsaved credential ${own[0]} from ${GATEWAY_APP_NAME}`);
      } else ctx.log(`    could not identify this run's credential (${own.length} named ${displayName}); none were removed. Check az ad app credential list --id ${appId}.`);
      const reason = azFailure(error) === "refused" ? `Key Vault refused the write${vaultForbidden(error) ? " (Forbidden)" : ""}` : "The Key Vault write was not sent";
      throw new Error(`${reason} for ${entraSecretName(ctx.env)}. Check sign-in and access to ${VAULT} before running this again.`);
    }
    ctx.log(`    wrote ${entraSecretName(ctx.env)} to Key Vault (fingerprint ${fingerprint(password)}${added.length === 1 ? `, credential ${added[0]}` : ""})`);
    return;
  }
  if (step.adminSecret) {
    if (ctx.created.adminSecret) throw new Error(`The new ${ADMIN_APP_NAME} credential is not visible. Check the keychain before running this again.`);
    // A failed write or readback alone doesn't show that the keychain lacks the new secret.
    const { appId, displayName, ownKeyIds, resetCall } = namedReset(ctx, step.calls[0]);
    const password = secretFromAz(await execCall(ctx, resetCall), `The ${ADMIN_APP_NAME} app's new client secret`);
    try {
      await storeAdminSecret({ runner: ctx.runner, tenantId: ctx.tenantId, appId, secret: password });
    } catch {
      const kept = `The admin credential ${displayName} is kept. Check ${adminKeychainService(ctx.tenantId)} before running this again.`;
      let stored;
      try {
        stored = await readAdminSecret({ runner: ctx.runner, tenantId: ctx.tenantId, appId });
      } catch {
        throw new Error(`The keychain write could not be verified. ${kept}`);
      }
      if (stored === password) throw new Error(`The keychain now holds the new secret despite an earlier error. ${kept}`);
      let added = await ownKeyIds();
      for (let attempt = 0; added.length !== 1 && attempt < GRAPH_LAG_TRIES; attempt += 1) {
        await ctx.sleep(GRAPH_LAG_MS);
        added = await ownKeyIds();
      }
      if (added.length === 1) {
        await out(ctx, "az", ["ad", "app", "credential", "delete", "--id", appId, "--key-id", added[0]]);
        ctx.log(`    removed the unsaved credential ${added[0]} from ${ADMIN_APP_NAME}`);
      } else {
        ctx.log(`    a credential named ${displayName} may be left on ${ADMIN_APP_NAME} (${added.length} found); delete it with az ad app credential delete --id ${appId} --key-id <its keyId>`);
      }
      throw new Error(`security -i failed or the keychain item doesn't read back as the new secret. Check keychain access before running this again.`);
    }
    ctx.created.adminSecret = true;
    ctx.log(`    stored the ${ADMIN_APP_NAME} app's new client secret (${displayName}) in the keychain as ${adminKeychainService(ctx.tenantId)} (fingerprint ${fingerprint(password)}, ends ${resetCall.args[resetCall.args.indexOf("--end-date") + 1]})`);
    return;
  }
  if (step.appleProvider) {
    const { slot, tags } = await liveAppleSlot(ctx);
    const certificateData = trimOneNewline(await out(ctx, "az", ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", appleKeySecretName(slot, ctx.env), "--query", "value", "-o", "tsv", ...SUB]));
    const apple = ctx.record.apple;
    // The key and the record's Key ID must be the pair the import tagged (Task 7 review C1).
    const problem = appleKeyProblem({ tags, recordedKeyId: apple.keyIds?.[slot], value: certificateData });
    if (problem) throw new Error(`Apple key slot ${slot} for ${ctx.env} can't be sent: ${problem}. Nothing was sent; re-import the slot with --apple-key-file.`);
    // Key Vault holds the whole PEM; Graph takes only its Base64 body (spike Step 5).
    const body = { "@odata.type": APPLE_TYPE, displayName: "Sign in with Apple", developerId: apple.developerId, serviceId: apple.serviceId, keyId: apple.keyIds?.[slot], certificateData: appleCertificateData(certificateData) };
    await execCall(ctx, step.calls[1], JSON.stringify(body));
    ctx.created.apple = true;
    ctx.log(`    created the Apple provider with key slot ${slot}`);
    const renewedAt = new Date(ctx.now()).toISOString();
    await out(ctx, "az", appleActiveSetArgs(ctx.env, renewedAt), { input: slot });
    ctx.log(`    recorded slot ${slot} as live in ${appleActiveSecretName(ctx.env)}, ${APPLE_RENEWED_TAG} ${renewedAt}`);
    return;
  }
  let last = "";
  for (const stepCall of step.calls) {
    // Include the payload: different changes to the same object must still be sent.
    const key = callKey(stepCall);
    if (ctx.created.calls.has(key)) {
      ctx.log(`    already done: ${stepCall.args.slice(0, 4).join(" ")}`);
      continue;
    }
    try {
      last = await withRetry(ctx, step.retry, stepCall);
    } catch (error) {
      if (mayHaveWorked(error) || !stepCall.doneIf?.test(`${error?.message ?? ""} ${error?.stderr ?? ""}`)) throw error;
      ctx.log(`    already done: ${stepCall.args.slice(0, 4).join(" ")}`);
      last = "";
    }
    ctx.created.calls.add(key);
    if (stepCall.permissions) {
      const { appId, entries } = stepCall.permissions;
      ctx.created.permissions.set(appId, [...(ctx.created.permissions.get(appId) ?? []), ...entries]);
    }
    if (stepCall.role) ctx.created.roles.push(stepCall.role);
  }
  if (step.adminRoles) ctx.created.adminRoles = true;
  if (step.creates?.app) ctx.created.apps[step.creates.app] = JSON.parse(last || "{}");
  if (step.creates?.servicePrincipal) ctx.created.servicePrincipals.add(step.creates.servicePrincipal);
  if (step.grantScopes) ctx.created.grantScopes = step.grantScopes;
  if (step.creates?.flow) ctx.created.flow = true;
  if (step.creates?.flowApp) ctx.created.flowApps.add(step.creates.flowApp);
  if (step.creates?.flowIdp) ctx.created.flowIdps.add(step.creates.flowIdp);
}

// The key slot to send: a, unless it is tagged revoked.
async function liveAppleSlot(ctx) {
  for (const slot of ["a", "b"]) {
    const tags = (await maybe(() => azJson(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", appleKeySecretName(slot, ctx.env), "--query", "tags", "-o", "json", ...SUB]))) ?? null;
    if (tags && !isRevoked(tags)) return { slot, tags };
  }
  throw new Error(`Neither Apple key slot for ${ctx.env} is imported and unrevoked; import one with --apple-key-file.`);
}

function updateRecord(record, state) {
  const next = structuredClone(record);
  if (state.tenant?.id) next.tenant = { name: state.tenant.name, subdomain: state.tenant.subdomain ?? state.tenant.name, id: state.tenant.id, domain: state.tenant.domain };
  else if (state.tenant?.name) next.tenant = { ...(next.tenant ?? {}), name: state.tenant.name };
  if (state.storage) next.storage = { account: state.storage.account, id: state.storage.id, endpoint: state.storage.endpoint };
  for (const key of ["gatewayIdentity", "checksIdentity"]) {
    if (state[key]) next[key] = { name: state[key].name, id: state[key].id, clientId: state[key].clientId, principalId: state[key].principalId, tenantId: state[key].tenantId };
  }
  if (state.vaultId) next.keyVault = { name: VAULT, id: state.vaultId, entraClientSecret: entraSecretName(record.env) };
  for (const key of ["gatewayApp", "automationApp", "adminApp"]) {
    if (state[key]) next[key] = { appId: state[key].appId, objectId: state[key].id, servicePrincipalId: state[key].servicePrincipalId };
  }
  if (state.apple) next.apple = { ...(next.apple ?? {}), providerId: state.apple.id };
  if (state.userFlow) next.userFlow = { id: state.userFlow.id, displayName: environment(record.env).userFlowName };
  return next;
}

async function vaultId(ctx) {
  return (await out(ctx, "az", ["keyvault", "show", "-n", VAULT, "--query", "id", "-o", "tsv", ...SUB])).trim();
}

async function reconcile(ctx) {
  ctx.vaultId = await vaultId(ctx);
  ctx.vaultReadable = await ensureOperatorRole(ctx, "Key Vault Secrets Officer", ctx.vaultId);
  if (!ctx.vaultReadable) ctx.log("The operator can't read Key Vault until that role exists, so this dry run plans every vault secret as missing.");
  let staleReads = 0;
  let previous;
  for (let pass = 0; pass < 30; pass += 1) {
    const state = await readState(ctx, previous);
    previous = state;
    if (!ctx.dryRun) {
      ctx.record = updateRecord(ctx.record, state);
      saveRecord(ctx.record, ctx.recordDir);
    }
    const steps = plan({ env: ctx.env, state, record: ctx.record, now: ctx.now() });
    if (steps.length === 0) {
      ctx.log(`${ctx.env}: everything is in place.`);
      return;
    }
    if (ctx.dryRun) {
      if (state.graph && !state.adminGraph) ctx.log(`The ${ADMIN_APP_NAME} app can't sign in yet, so this dry run can't read the tenant's email code, Apple provider or user flow.`);
      for (const step of steps) {
        ctx.log(`==> ${step.name}`);
        for (const stepCall of step.calls) ctx.log(`    would run: ${describe(stepCall)}`);
        if (step.stop) {
          ctx.log(step.stop);
          break;
        }
      }
      ctx.log("Dry run: nothing was changed.");
      return;
    }
    if (steps.every((step) => step.calls.length && step.calls.every((item) => ctx.created.calls.has(callKey(item))))) {
      if (++staleReads > GRAPH_LAG_TRIES) throw new Error(`These changes are not visible yet: ${steps.map(({ name }) => name).join(", ")}. Check their state before running this again.`);
      await ctx.sleep(GRAPH_LAG_MS);
      continue;
    }
    staleReads = 0;
    for (const step of steps) {
      ctx.log(`==> ${step.name}`);
      await execStep(ctx, step);
      if (step.stop) {
        ctx.log(step.stop);
        throw new Stop(step.stop.split("\n")[0]);
      }
      if (step.reread) break;
    }
  }
  throw new Error("The reconcile did not settle after 30 passes.");
}

// --- Apple key import --------------------------------------------------------------------------------------------

// Apple names each downloaded key AuthKey_<Key ID>.p8; the .p8 itself holds no Key ID.
const KEY_ID = /^[A-Z0-9]{10}$/;
function appleKeyIdFor(ctx, { file, slot, keyId: given }) {
  const fromName = /^AuthKey_([A-Z0-9]{10})\.p8$/.exec(basename(file))?.[1];
  if (given !== undefined && !KEY_ID.test(given)) throw new Error(`--apple-key-id ${given} is not an Apple Key ID (10 capital letters or digits).`);
  if (given && fromName && given !== fromName) throw new Error(`${basename(file)} names Key ID ${fromName}, but --apple-key-id says ${given}; nothing was imported.`);
  const keyId = given ?? fromName;
  if (!keyId) throw new Error(`${basename(file)} isn't named AuthKey_<Key ID>.p8; pass the key's Key ID with --apple-key-id.`);
  const other = slot === "a" ? "b" : "a";
  if (ctx.record.apple?.keyIds?.[other] === keyId) throw new Error(`Key ID ${keyId} is already recorded for slot ${other} in identity-${ctx.env}.json; one key can't fill both slots. Nothing was imported.`);
  return keyId;
}

async function importAppleKey(ctx, { file, slot, keepFile, keyId: givenKeyId }) {
  const name = appleKeySecretName(slot, ctx.env);
  const keyId = appleKeyIdFor(ctx, { file, slot, keyId: givenKeyId });
  const key = readFileSync(file, "utf8");
  if (!key.includes("PRIVATE KEY")) throw new Error(`${file} is not a .p8 private key.`);
  // The Key ID and fingerprint bind this key to its slot's recorded Key ID; the renewal checks both (review C1).
  const setArgs = ["keyvault", "secret", "set", "--vault-name", VAULT, "--name", name, "--file", "/dev/stdin", "--encoding", "utf-8", "--tags", `imported-at=${new Date(ctx.now()).toISOString()}`, `${KEY_ID_TAG}=${keyId}`, `${FINGERPRINT_TAG}=${fingerprint(key)}`, "--query", "id", "-o", "tsv", ...SUB];
  if (ctx.dryRun) {
    await ensureOperatorRole(ctx, "Key Vault Secrets Officer", await vaultId(ctx));
    ctx.log(`    would run: az ${setArgs.join(" ")} (stdin: ***)`);
    ctx.log(`    would delete ${file} once Key Vault returns the same key${keepFile ? " (no: --keep-file)" : ""}`);
    return;
  }
  await ensureOperatorRole(ctx, "Key Vault Secrets Officer", await vaultId(ctx));
  // A new version carries only the tags given here, so a `revoked` tag on the slot's old key is cleared.
  try {
    await writeVault(ctx, () => out(ctx, "az", setArgs, { input: key }));
  } catch (error) {
    const reason = mayHaveWorked(error) ? "Key Vault may have saved the key" : "The key was not saved";
    throw new Error(`${reason}; the file was kept. Check ${name}'s tags and access before importing again.`);
  }
  const stored = trimOneNewline(await out(ctx, "az", ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "value", "-o", "tsv", ...SUB]));
  if (fingerprint(stored) !== fingerprint(key)) throw new Error(`${name} as read back does not match ${file}; the file was kept.`);
  const tags = (await azJson(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "tags", "-o", "json", ...SUB])) ?? {};
  if (isRevoked(tags)) throw new Error(`${name} still carries a revoked tag after the import; the file was kept.`);
  if (tags[KEY_ID_TAG] !== keyId || tags[FINGERPRINT_TAG] !== fingerprint(key)) throw new Error(`${name} as read back lacks its Key ID or fingerprint tag; the file was kept.`);
  ctx.log(`Imported ${name} (Key ID ${keyId}, fingerprint ${fingerprint(key)}); revoked tag clear.`);
  const recorded = ctx.record.apple?.keyIds?.[slot] ?? null;
  if (recorded !== keyId) {
    ctx.record = { ...ctx.record, apple: { ...(ctx.record.apple ?? {}), keyIds: { ...(ctx.record.apple?.keyIds ?? {}), [slot]: keyId } } };
    saveRecord(ctx.record, ctx.recordDir);
    ctx.log(`Changed identity-${ctx.env}.json apple.keyIds.${slot} from ${recorded ?? "null"} to ${keyId}; commit it to main, or the renewal refuses this slot.`);
  }
  if (keepFile) {
    ctx.log(`Kept ${file} (--keep-file).`);
  } else {
    unlinkSync(file);
    ctx.log(`Deleted ${file}.`);
  }
}

// --- Seeding and invites -----------------------------------------------------------------------------------------

// The accounts store, as the signed-in operator, who first gets Storage Table Data Contributor on this env's
// accounts storage account (review I3).
async function storeFor(ctx) {
  const endpoint = ctx.record.storage?.endpoint;
  const id = ctx.record.storage?.id;
  if (!endpoint || !id) throw new Error(`identity-${ctx.env}.json has no accounts store yet; run provision-identity.mjs --env ${ctx.env} first.`);
  await ensureOperatorRole(ctx, "Storage Table Data Contributor", id);
  return ctx.openStore({ endpoint, record: ctx.record });
}

async function seedAri(ctx) {
  if (ctx.dryRun) {
    ctx.log(`Would seed Ari's account (binding ${ctx.settings.repo}) in ${ctx.record.storage?.endpoint ?? `${ctx.settings.storage} once created`}.`);
    return;
  }
  const store = await storeFor(ctx);
  const known = ctx.record.ari?.accountId;
  // An existing account is never seeded again: seed() writes deskAccess true and the binding, which would undo a
  // deliberate "access off" or binding change.
  if (known && (await propagated(ctx, () => store.getAccount(known), "Reading the accounts store"))) {
    ctx.log(`Ari's account ${known} exists; left as it is.`);
  } else {
    const binding = { kind: "github", repo: ctx.settings.repo, author: { name: ARI.displayName, email: ARI.authorEmail } };
    const accountId = known ?? randomUUID();
    await propagated(ctx, () => seed({ store, displayName: ARI.displayName, binding, accountId }), "Writing to the accounts store");
    ctx.record = { ...ctx.record, ari: { accountId, githubUserId: ARI.githubUserId, githubLogin: ARI.githubLogin } };
    saveRecord(ctx.record, ctx.recordDir);
    ctx.log(`Seeded Ari's account ${accountId}, bound to ${ctx.settings.repo}; recorded in identity-${ctx.env}.json.`);
  }
}

async function inviteAri(ctx) {
  const accountId = ctx.record.ari?.accountId;
  if (!accountId) throw new Error(`identity-${ctx.env}.json records no accountId for Ari; run --seed-ari first.`);
  const ttlMs = ctx.settings.inviteTtlMs;
  if (ctx.dryRun) {
    ctx.log(`Would issue an invite to ${accountId} for ${ttlMs / 3600_000} hours.`);
    return;
  }
  const store = await storeFor(ctx);
  const { token } = await propagated(ctx, () => issueInvite({ store, accountId, ttlMs, now: ctx.now() }), "Writing to the accounts store");
  const link = `${ctx.settings.publicUrl}/invite/${token}`;
  if (ctx.env !== "prod") {
    ctx.log(`Invite link for ${accountId} (test tenant, ${ttlMs / 3600_000} hours): ${link}`);
    return;
  }
  // Production's link is a bearer credential: a 0600 file, opened in the browser, never printed.
  const dir = join(ctx.home, ".ouro");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `invite-${ctx.env}.url`);
  writeFileSync(file, `${link}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  ctx.log(`Issued an invite to ${accountId} for ${ttlMs / 3600_000} hours; the link is in ${file} (mode 0600) and is not printed.`);
  if (ctx.browserContext && ctx.openerCommand) {
    await out(ctx, ctx.openerCommand.cmd, [...ctx.openerCommand.args, "--url-file", file, "--context", ctx.browserContext]);
    ctx.log(`Opened it in browser context ${ctx.browserContext}.`);
  } else {
    ctx.log("Open it with the CDP opener in the browser context that will start the claude.ai connection (set DESK_CDP_OPENER and pass --browser-context <name>).");
  }
}

// --- Container App secrets ---------------------------------------------------------------------------------------

const appArgs = (app) => ["-n", app, "-g", APPS_RESOURCE_GROUP];
const showApp = async (ctx, app) => azJson(ctx, ["containerapp", "show", ...appArgs(app), "-o", "json", ...SUB]);
const readAppSecret = async (ctx, app, name) => out(ctx, "az", ["containerapp", "secret", "show", ...appArgs(app), "--secret-name", name, "--query", "value", "-o", "tsv", ...SUB]);
const latestRevision = async (ctx, app) => (await out(ctx, "az", ["containerapp", "show", ...appArgs(app), "--query", "properties.latestReadyRevisionName", "-o", "tsv", ...SUB])).trim();
const gatewayEnv = (shown) => (shown.properties.template.containers.find(({ name }) => name === "gateway") ?? shown.properties.template.containers[0]).env ?? [];

// Writes the whole app with `changes` (app-yaml.mjs) and deletes the document afterwards.
async function updateApp(ctx, app, shown, changes, summary) {
  // Staging never holds production's pull identity (re-review N-I1).
  const forbidIdentities = app === STAGING_APP ? [PROD_PULL_IDENTITY] : [];
  const text = buildAppYaml({ shownYaml: shown, ...changes, forbidIdentities });
  if (ctx.dryRun) {
    ctx.log(`    would run: az containerapp update ${appArgs(app).join(" ")} --yaml <whole app, ${summary}, secret values ***>`);
    return false;
  }
  const { file, dir } = writeAppYaml(text);
  try {
    await out(ctx, "az", ["containerapp", "update", ...appArgs(app), "--yaml", file, "--output", "none", ...SUB]);
  } catch (error) {
    // Nothing in updateApp writes to the app before this update.
    if (isKeyVaultFillFailure(error.stderr)) throw new Error(keyVaultFillFailure());
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // az rewrites the document before sending it (it fills value-less secrets, Key Vault references included, and
  // drops the identity map), so every write is checked against the app as it now is (review C1 and I1).
  const after = await showApp(ctx, app);
  const secretList = (await azJson(ctx, ["containerapp", "secret", "list", ...appArgs(app), "-o", "json", ...SUB])) ?? [];
  checkWritten({ before: shown, after, secretList, keyVaultSecrets: changes.keyVaultSecrets ?? {}, forbidIdentities });
  ctx.log(`Checked ${app}: every secret, Key Vault reference and identity is still there.`);
  return true;
}

async function restartLatest(ctx, app) {
  const revision = await latestRevision(ctx, app);
  if (!revision) throw new Error(`${app} has no ready revision to restart; it reads the secrets when its next revision starts.`);
  await out(ctx, "az", ["containerapp", "revision", "restart", ...appArgs(app), "--revision", revision, "--output", "none", ...SUB]);
  ctx.log(`Restarted ${app} revision ${revision} so it reads the secrets.`);
}

function requireTest(ctx, flag) {
  if (ctx.env !== "test") throw new Error(`${flag} runs only with --env test: it changes the staging app.`);
}

async function copyAppSecrets(ctx) {
  requireTest(ctx, "--copy-app-secrets");
  const values = {};
  for (const name of APP_SECRETS) {
    const value = trimOneNewline(await readAppSecret(ctx, PROD_APP, name));
    if (!value || value === "unset") throw new Error(`${PROD_APP}'s ${name} is not set; nothing was copied.`);
    values[name] = value;
  }
  const shown = await showApp(ctx, STAGING_APP);
  if (await updateApp(ctx, STAGING_APP, shown, { setSecrets: values }, "the GitHub App's four secrets from production")) await restartLatest(ctx, STAGING_APP);
  for (const name of APP_SECRETS) ctx.log(`${ctx.dryRun ? "Would copy" : "Copied"} ${name} to ${STAGING_APP} (fingerprint ${fingerprint(values[name])}).`);
}

async function clearAppSecrets(ctx) {
  requireTest(ctx, "--clear-app-secrets");
  const shown = await showApp(ctx, STAGING_APP);
  if (await updateApp(ctx, STAGING_APP, shown, { setSecrets: Object.fromEntries(APP_SECRETS.map((name) => [name, "unset"])) }, "the four desk-app secrets as unset")) {
    await restartLatest(ctx, STAGING_APP);
    ctx.log(`Wrote unset over ${APP_SECRETS.join(", ")} on ${STAGING_APP}.`);
  }
}

// --- Signing keys (Task 3's checks in signing-keys.mjs, wired to the runner) --------------------------------------

async function keysLine(ctx, app, revision) {
  // 300 is the most az accepts (`--tail must be between 0 and 300`). These are the last 300 lines, so a revision that has
  // logged more since it started no longer shows its keys line here (rehearsal open item for Task 10).
  const text = await out(ctx, "az", ["containerapp", "logs", "show", ...appArgs(app), "--revision", revision, "--type", "console", "--tail", "300", "--format", "text", ...SUB]);
  return newestKeysLine(text, { revision });
}

async function probe(ctx, when) {
  const name = ctx.settings.probe;
  await out(ctx, ctx.probeCommand.cmd, [...ctx.probeCommand.args, "status", "--name", name]);
  ctx.log(`Probe ${name} passed ${when}.`);
}

// After an update that changed the template: the new revision's name, once it is ready.
async function newRevision(ctx, app, before) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const revision = await latestRevision(ctx, app);
    if (revision && revision !== before) return revision;
    await ctx.sleep(POLL_MS);
  }
  throw new Error(`${app} has no new ready revision after ${(40 * POLL_MS) / 60_000} minutes.`);
}

async function newKeysLine(ctx, app, revision) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const line = await keysLine(ctx, app, revision);
    if (line) return line;
    await ctx.sleep(POLL_MS);
  }
  return null;
}

async function migrateClientKey(ctx) {
  const app = ctx.settings.app;
  const shown = await showApp(ctx, app);
  const env = gatewayEnv(shown);
  const held = new Set(shown.properties.configuration.secrets.map(({ name }) => name));
  const signingKey = secretFromAz(await readAppSecret(ctx, app, "desk-signing-key"), "desk-signing-key");
  if (env.some(({ name, secretRef }) => name === "DESK_CLIENT_KEY" && secretRef === CLIENT_KEY_MIGRATION.secret) && held.has(CLIENT_KEY_MIGRATION.secret)) {
    const clientKey = secretFromAz(await readAppSecret(ctx, app, CLIENT_KEY_MIGRATION.secret), CLIENT_KEY_MIGRATION.secret);
    checkReadBack({ clientKey, signingKey });
    ctx.log(`${app} is already migrated: DESK_CLIENT_KEY reads desk-client-key, fingerprint ${fingerprint(clientKey)}, equal to desk-signing-key's.`);
    return;
  }
  const revision = await latestRevision(ctx, app);
  const logged = await keysLine(ctx, app, revision);
  const source = checkCopySource({ signingKey, logged });
  ctx.log(`desk-signing-key fingerprint ${fingerprint(signingKey)}; ${source.probe ? `revision ${revision} logs no keys line (an image before v1b-1), so the probe stands in` : `matches revision ${revision}'s logged signing key`}.`);
  if (ctx.dryRun) {
    await updateApp(ctx, app, shown, { setSecrets: { [CLIENT_KEY_MIGRATION.secret]: signingKey }, secretRefs: CLIENT_KEY_MIGRATION.env }, "desk-client-key = desk-signing-key, DESK_CLIENT_KEY -> desk-client-key");
    return;
  }
  if (source.probe) await probe(ctx, "before the copy");
  await updateApp(ctx, app, shown, { setSecrets: { [CLIENT_KEY_MIGRATION.secret]: signingKey }, secretRefs: CLIENT_KEY_MIGRATION.env }, "client key");
  const clientKey = secretFromAz(await readAppSecret(ctx, app, CLIENT_KEY_MIGRATION.secret), CLIENT_KEY_MIGRATION.secret);
  checkReadBack({ clientKey, signingKey: secretFromAz(await readAppSecret(ctx, app, "desk-signing-key"), "desk-signing-key") });
  ctx.log(`desk-client-key reads back with fingerprint ${fingerprint(clientKey)}, equal to desk-signing-key's.`);
  const restarted = await newRevision(ctx, app, revision);
  const after = source.probe ? await keysLine(ctx, app, restarted) : await newKeysLine(ctx, app, restarted);
  const result = checkClientKeyLine({ signingKey, logged: after });
  if (result.probe) {
    await probe(ctx, "after the copy");
    ctx.log(`Revision ${restarted} logs no keys line, so the client key is unconfirmed until an image that logs it starts; the probe confirms the signing key only.`);
  } else {
    ctx.log(`Revision ${restarted} logs client ${after.client} client-from DESK_CLIENT_KEY: confirmed.`);
  }
}

// After a write or restart: polls the app's latest ready revision until its newest keys line passes `accepts`, and
// returns that line, or the last line seen (null if none) when it never does. The revision is read again each time,
// because an update may start a new revision after the poll begins.
async function awaitKeysLine(ctx, app, accepts, tries = 20) {
  let last = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const revision = await latestRevision(ctx, app);
    last = revision ? await keysLine(ctx, app, revision) : null;
    if (last && accepts(last)) return { line: last, confirmed: true };
    await ctx.sleep(POLL_MS);
  }
  return { line: last, confirmed: false };
}

// For a signing key that may have leaked (Task 3 review M5): nothing sealed with the old keys stays valid.
async function emergencyRotate(ctx) {
  const app = ctx.settings.app;
  const shown = await showApp(ctx, app);
  const changes = emergencyChanges({ appEnv: gatewayEnv(shown), heldSecrets: shown.properties.configuration.secrets.map(({ name }) => name) });
  ctx.log(`Emergency rotation on ${app}: new signing key ${fingerprint(changes.setSecrets["desk-signing-key"])}, new client key ${fingerprint(changes.setSecrets["desk-client-key"])}, no previous key. Every token and registered client stops working, so every client must register and sign in again.`);
  if (!(await updateApp(ctx, app, shown, changes, "new desk-signing-key and desk-client-key, no previous key"))) return;
  await restartLatest(ctx, app);
  const expected = (line) => {
    try {
      checkEmergencyLine({ changes, after: line });
      return true;
    } catch {
      return false;
    }
  };
  const { line } = await awaitKeysLine(ctx, app, expected);
  checkEmergencyLine({ changes, after: line });
  ctx.log(`${app} logs signing ${line.signing}, client ${line.client} from DESK_CLIENT_KEY and no previous key: the emergency rotation is confirmed.`);
}

// Rotates the gateway's Entra client secret without a sign-in outage and without ever writing an empty value (Task 8
// review findings 1 and 2). The old credential is deleted only when the gateway's own startup line shows the new
// secret's fingerprint; until then it stays, and a rerun picks the rotation up where it stopped.
async function rotateEntraSecret(ctx) {
  const { env, record } = ctx;
  const app = ctx.settings.app;
  const appId = record.gatewayApp?.appId;
  if (!appId || !record.tenant?.id) throw new Error(`identity-${env}.json records no gateway app or tenant; run provision-identity.mjs --env ${env} first.`);
  const signedIn = (await out(ctx, "az", ["account", "show", "--query", "tenantId", "-o", "tsv"])).trim();
  if (signedIn !== record.tenant.id) {
    throw new Error(`az's current account is in tenant ${signedIn || "(none)"}, not ${record.tenant.name} (${record.tenant.id}). Run: az login --tenant ${record.tenant.id} --allow-no-subscriptions, then az account set --subscription ${record.tenant.id}, and run this again.`);
  }
  const name = entraSecretName(env);
  await ensureOperatorRole(ctx, "Key Vault Secrets Officer", await vaultId(ctx));
  const tags = (await propagated(ctx, () => azJson(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "tags", "-o", "json", ...SUB]), "Reading Key Vault")) ?? {};
  const keyIds = async () => lines(await out(ctx, "az", ["ad", "app", "credential", "list", "--id", appId, "--query", "[].keyId", "-o", "tsv"]));
  const credentials = await keyIds();
  const pending = tags[PREVIOUS_KEY_ID_TAG] && credentials.includes(tags[PREVIOUS_KEY_ID_TAG]) && tags[KEY_ID_TAG] && credentials.includes(tags[KEY_ID_TAG]);
  let old;
  let newFingerprint;
  if (pending) {
    old = tags[PREVIOUS_KEY_ID_TAG];
    newFingerprint = fingerprint(secretFromAz(await out(ctx, "az", ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "value", "-o", "tsv", ...SUB]), name));
    ctx.log(`A rotation is under way: ${name} holds credential ${tags[KEY_ID_TAG]} (fingerprint ${newFingerprint}); the old credential ${old} is still on the app.`);
  } else {
    old = tags[KEY_ID_TAG] && credentials.includes(tags[KEY_ID_TAG]) ? tags[KEY_ID_TAG] : null;
    if (!old && credentials.length === 1) {
      [old] = credentials;
      ctx.log(`${name} names no credential on the app; the app has one, ${old}, so that is the one the gateway holds.`);
    }
    if (!old) throw new Error(`Can't tell which of the gateway app's ${credentials.length} credentials ${name} holds: its key-id tag is missing or names none of them. Find the credential (az ad app credential list --id ${appId}) and tag the secret with key-id=<keyId>; nothing was changed.`);
    // A name no other run shares, so this run finds and removes only its own credential (re-review N2).
    const displayName = `desk-gateway-${env}-${new Date(ctx.now()).toISOString().replace(/\.\d{3}Z$/, "Z")}-${randomBytes(3).toString("hex")}`;
    if (ctx.dryRun) {
      ctx.log(`    would run: az ad app credential reset --id ${appId} --append --display-name ${displayName} --years 1 --query password -o tsv`);
      ctx.log(`    would run: az keyvault secret set --vault-name ${VAULT} --name ${name} --file /dev/stdin --tags ${KEY_ID_TAG}=<new> ${PREVIOUS_KEY_ID_TAG}=${old} (stdin: ***)`);
      ctx.log(`    would restart ${app} and delete credential ${old} once the gateway logs the new fingerprint`);
      return;
    }
    const ownKeyIds = async () => lines(await out(ctx, "az", ["ad", "app", "credential", "list", "--id", appId, "--query", `[?displayName=='${displayName}'].keyId`, "-o", "tsv"]));
    const removeOwn = async () => {
      for (const keyId of await ownKeyIds()) {
        await out(ctx, "az", ["ad", "app", "credential", "delete", "--id", appId, "--key-id", keyId]);
        ctx.log(`    removed this run's unsaved credential ${keyId} from ${GATEWAY_APP_NAME}`);
      }
    };
    const readTags = async () => (await azJson(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "tags", "-o", "json", ...SUB])) ?? {};
    let password;
    let added;
    try {
      // secretFromAz refuses an empty or whitespace value, so a failed or odd reset never reaches Key Vault.
      password = secretFromAz(await out(ctx, "az", ["ad", "app", "credential", "reset", "--id", appId, "--append", "--display-name", displayName, "--years", "1", "--query", "password", "-o", "tsv"]), "The gateway's new client secret");
      added = await ownKeyIds();
      for (let attempt = 0; added.length !== 1 && attempt < GRAPH_LAG_TRIES; attempt += 1) {
        await ctx.sleep(GRAPH_LAG_MS);
        added = await ownKeyIds();
      }
      if (added.length !== 1) throw new Error(`Could not find the credential this run added (${displayName}, ${added.length} found); nothing was written to Key Vault.`);
      // Another run may have rotated since this one read the tags: stop rather than overwrite its secret.
      const now = await readTags();
      if (now[KEY_ID_TAG] !== tags[KEY_ID_TAG] || now[PREVIOUS_KEY_ID_TAG] !== tags[PREVIOUS_KEY_ID_TAG]) {
        throw new Error(`${name}'s tags changed while this run was working (key-id ${tags[KEY_ID_TAG] ?? "none"} -> ${now[KEY_ID_TAG] ?? "none"}): another rotation is running. Nothing was written; run --rotate entra-secret once at a time, after the other run finishes.`);
      }
    } catch (error) {
      await removeOwn();
      throw error;
    }
    try {
      await writeVault(ctx, () => out(ctx, "az", ["keyvault", "secret", "set", "--vault-name", VAULT, "--name", name, "--file", "/dev/stdin", "--encoding", "utf-8", "--tags", `${KEY_ID_TAG}=${added[0]}`, `${PREVIOUS_KEY_ID_TAG}=${old}`, "--query", "id", "-o", "tsv", ...SUB], { input: password }));
    } catch (error) {
      if (!mayHaveWorked(error)) {
        await removeOwn();
        const reason = azFailure(error) === "refused" ? "Key Vault refused the write" : "The write was not sent";
        throw new Error(`${reason} for ${name}. Check sign-in and access to ${VAULT} before rotating again.`);
      }
      // A matching tag confirms the write. A stale or unreadable tag cannot disprove it.
      const held = await readTags().then((current) => current[KEY_ID_TAG], () => null);
      if (held !== added[0]) {
        throw new Stop(`This run can't tell whether ${name} holds the new credential ${added[0]}. Both credentials are kept. Check the key-id tag after Key Vault catches up. If it names ${added[0]}, run --rotate entra-secret --env ${env} to finish. Only after confirming the write never landed, remove the unused credential with az ad app credential delete --id ${appId} --key-id ${added[0]}.`);
      }
      ctx.log(`Writing ${name} reported a failure, but its key-id tag names the new credential ${added[0]}, so the write landed; carrying on.`);
    }
    const stored = secretFromAz(await out(ctx, "az", ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "value", "-o", "tsv", ...SUB]), name);
    newFingerprint = fingerprint(password);
    if (fingerprint(stored) !== newFingerprint) throw new Error(`${name} reads back as ${fingerprint(stored)}, not the new secret's ${newFingerprint}; the old credential ${old} is kept.`);
    ctx.log(`Wrote ${name} (credential ${added[0]}, fingerprint ${newFingerprint}); the old credential ${old} stays until the gateway shows the new secret.`);
  }
  await restartLatest(ctx, app);
  const { line, confirmed } = await awaitKeysLine(ctx, app, (candidate) => candidate.entra === newFingerprint);
  if (!confirmed) {
    const seen = !line ? "logs no keys line" : line.entra ? `still logs entra ${line.entra}` : "logs no entra fingerprint (an image before this check)";
    throw new Stop(`${app} ${seen}, not the new secret's ${newFingerprint}, so the old credential ${old} is kept and sign-in keeps working. Run --rotate entra-secret again later (the platform reads a new Key Vault version within about 30 minutes); it deletes ${old} once the gateway shows the new secret.`);
  }
  ctx.log(`${app} revision ${line.revision} logs entra ${newFingerprint}: the gateway holds the new secret.`);
  await out(ctx, "az", ["ad", "app", "credential", "delete", "--id", appId, "--key-id", old]);
  ctx.log(`Deleted the old credential ${old} from ${GATEWAY_APP_NAME}.`);
}

async function rotate(ctx) {
  const app = ctx.settings.app;
  if (ctx.env !== "test") refuseRotation({ env: ctx.env, appEnv: [], now: ctx.now() });
  const shown = await showApp(ctx, app);
  refuseRotation({ env: ctx.env, appEnv: gatewayEnv(shown), now: ctx.now() });
  const signingKey = secretFromAz(await readAppSecret(ctx, app, "desk-signing-key"), "desk-signing-key");
  const revision = await latestRevision(ctx, app);
  const before = await keysLine(ctx, app, revision);
  const changes = rotationChanges({ signingKey, logged: before, now: ctx.now() });
  const newKey = changes.setSecrets["desk-signing-key"];
  ctx.log(`Rotating: signing ${fingerprint(signingKey)} -> ${fingerprint(newKey)}; previous ${fingerprint(signingKey)} until ${changes.setEnv.DESK_SIGNING_KEY_PREVIOUS_UNTIL}; client ${before.client} unchanged.`);
  if (!(await updateApp(ctx, app, shown, changes, "new desk-signing-key, desk-signing-key-previous, DESK_SIGNING_KEY_PREVIOUS_UNTIL"))) return;
  const restarted = await newRevision(ctx, app, revision);
  const after = await newKeysLine(ctx, app, restarted);
  checkRotatedLine({ before, after });
  ctx.log(`Revision ${restarted} logs signing ${after.signing}, previous ${after.previous} until ${after.until}, client ${after.client} from DESK_CLIENT_KEY: rotation confirmed.`);
}

// --- Entry -------------------------------------------------------------------------------------------------------

export function parseFlags(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      env: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "apple-key-file": { type: "string" },
      "apple-key-slot": { type: "string" },
      "apple-key-id": { type: "string" },
      "keep-file": { type: "boolean", default: false },
      "seed-ari": { type: "boolean", default: false },
      "invite-ari": { type: "boolean", default: false },
      "copy-app-secrets": { type: "boolean", default: false },
      "clear-app-secrets": { type: "boolean", default: false },
      migrate: { type: "string" },
      rotate: { type: "string" },
      emergency: { type: "boolean", default: false },
      "browser-context": { type: "string" },
    },
  });
  environment(values.env);
  const actions = ["apple-key-file", "seed-ari", "invite-ari", "copy-app-secrets", "clear-app-secrets", "migrate", "rotate"].filter((name) => values[name] !== undefined && values[name] !== false);
  if (actions.length > 1) throw new Error(`Run one action at a time; got ${actions.map((name) => `--${name}`).join(", ")}.`);
  if (values.migrate !== undefined && values.migrate !== "client-key") throw new Error("Only --migrate client-key exists.");
  if (values.rotate !== undefined && values.rotate !== "signing-key" && values.rotate !== "entra-secret") throw new Error("Only --rotate signing-key and --rotate entra-secret exist.");
  if (values.emergency && values.rotate !== "signing-key") throw new Error("--emergency goes only with --rotate signing-key.");
  if (values["apple-key-file"] && !["a", "b"].includes(values["apple-key-slot"])) throw new Error("--apple-key-file needs --apple-key-slot a or b.");
  return {
    env: values.env,
    flags: {
      dryRun: values["dry-run"],
      appleKeyFile: values["apple-key-file"],
      appleKeySlot: values["apple-key-slot"],
      keepFile: values["keep-file"],
      seedAri: values["seed-ari"],
      inviteAri: values["invite-ari"],
      copyAppSecrets: values["copy-app-secrets"],
      clearAppSecrets: values["clear-app-secrets"],
      migrate: values.migrate,
      rotate: values.rotate,
      browserContext: values["browser-context"],
      appleKeyId: values["apple-key-id"],
      emergency: values.emergency,
    },
  };
}

async function defaultOpenStore({ endpoint, record }) {
  const [{ createTableStore }, { AzureCliCredential }] = await Promise.all([import("../src/accounts/store.js"), import("@azure/identity")]);
  // The operator's own az sign-in to the Azure tenant that holds the storage account.
  return createTableStore({ endpoint, credential: new AzureCliCredential(record.gatewayIdentity?.tenantId ? { tenantId: record.gatewayIdentity.tenantId } : {}) });
}

export async function run({
  env,
  flags = {},
  runner = defaultRunner,
  log = (line) => console.log(line),
  home = homedir(),
  now = Date.now,
  recordDir = HERE,
  openStore = defaultOpenStore,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  probeCommand = { cmd: process.execPath, args: [join(HERE, "mcp-probe.mjs")] },
  openerCommand = process.env.DESK_CDP_OPENER ? { cmd: process.execPath, args: [process.env.DESK_CDP_OPENER] } : null,
  fetch = globalThis.fetch,
}) {
  const settings = environment(env);
  const ctx = { env, settings, record: loadRecord(env, recordDir), created: { apps: {}, calls: new Set(), permissions: new Map(), roles: [], servicePrincipals: new Set(), grantScopes: [], gatewayPasswords: 0, apple: false, flow: false, flowApps: new Set(), flowIdps: new Set(), adminSecret: false, adminRoles: false }, runner, fetch, log, home, now, recordDir, openStore, sleep, probeCommand, openerCommand, dryRun: Boolean(flags.dryRun), browserContext: flags.browserContext };
  if (ctx.dryRun) log(`Dry run for ${env}: reads only; every write is printed instead, secret input as ***.`);
  if (flags.appleKeyFile) return importAppleKey(ctx, { file: flags.appleKeyFile, slot: flags.appleKeySlot, keepFile: flags.keepFile, keyId: flags.appleKeyId });
  if (flags.inviteAri) return inviteAri(ctx);
  if (flags.copyAppSecrets) return copyAppSecrets(ctx);
  if (flags.clearAppSecrets) return clearAppSecrets(ctx);
  if (flags.migrate === "client-key") return migrateClientKey(ctx);
  if (flags.rotate === "signing-key") return flags.emergency ? emergencyRotate(ctx) : rotate(ctx);
  if (flags.rotate === "entra-secret") return rotateEntraSecret(ctx);
  try {
    await reconcile(ctx);
  } catch (error) {
    // Seeding needs only the accounts store, so a stop on a later step (Apple under outcome B) doesn't block it.
    if (flags.seedAri && error instanceof Stop && ctx.record.storage?.id) await seedAri(ctx);
    throw error;
  }
  if (flags.seedAri) await seedAri(ctx);
}

export { defaultRunner };

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { env, flags } = parseFlags(process.argv.slice(2));
    await run({ env, flags });
  } catch (error) {
    process.stderr.write(`provision-identity: ${error.message}\n`);
    process.exit(error instanceof Stop ? 2 : 1);
  }
}
