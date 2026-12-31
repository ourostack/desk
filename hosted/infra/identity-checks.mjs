#!/usr/bin/env node
// The daily identity checks and the monthly Apple client-secret renewal for one Ouro tenant, run by
// .github/workflows/identity-checks.yml (and by hand under the operator's az sign-in).
//
//   node hosted/infra/identity-checks.mjs --env test|prod [--renew-apple] [--alert-file <path>]
//       Refuses to run unless az's current account is in the tenant identity-<env>.json records. Then, with
//       --renew-apple (outcome A only), PATCHes the Apple provider with the other key slot, read inside this process.
//       A slot is sent only when its Key Vault tags prove the pair: the Key ID tag equals the record's Key ID and the
//       key matches the fingerprint taken at import. An unproven slot means nothing is sent. A revoked or missing next
//       slot means the live slot is re-sent (after the same proof) and the run alerts. apple-renewed-at is written only
//       after Graph accepts a PATCH that changes the slot and the provider, read back, shows the new Key ID. Then:
//         entra-client-secret   the credential the gateway uses (the keyId tagged on entra-client-secret-<env>) ends
//                               more than 30 days from now
//         apple-secret-age      the Apple client secret (six months from apple-renewed-at) ends more than 30 days out
//         azure-credit          (prod only) the subscription both tenants bill to is on, its spending limit is on, and less
//                               than half the month's credit is spent
//       Any failure exits 1 with one line on stderr. --alert-file then holds the alert: check names and dates only,
//       because the issue it becomes is public.
//   node hosted/infra/identity-checks.mjs --env test|prod --show-apple-key
//       Prints the Key ID the Apple provider uses and which recorded slot that is; exits 1 when it is neither. The
//       audit log can't tell: a PATCH of the provider logs only "Set federation settings on domain", with no Key ID
//       (spike, 2026-10-11, Step 5).
//   ... --admin-app (with any of the above, on the operator's machine)
//       Calls Graph as the tenant's ouro-identity-admin app, with an app-only token made from the secret in the macOS
//       keychain (admin-graph.mjs), instead of through az. az's own sign-in is delegated and can't reach the Apple
//       provider (spike Step 3); the workflow's az sign-in is the automation app, which can.
//   node hosted/infra/identity-checks.mjs --env test|prod --record-apple-upload a|b
//       Outcome B (or none recorded): after a manual admin-center upload of the other slot's key, records that slot
//       and the time, once Graph's Apple provider shows that slot's Key ID and the slot recorded as live is the other
//       one. Re-recording the live slot is refused: Graph can't show a same-key upload.
//
// Graph calls go to az's current account, which must be the Ouro tenant (the automation app in the workflow), or with
// --admin-app to the admin app's own token, which must be for the record's tenant; Key
// Vault calls name the subscription, which selects the id-ouro-identity-checks sign-in. Nothing
// here calls Graph in the subscription's own tenant. Every call goes through `runner`, so tests replace it. No key,
// secret, hint or accountId is ever an argument or printed.
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { APPLE_RENEWED_TAG, KEY_ID_TAG, SUBSCRIPTION, VAULT, appleActiveSecretName, appleActiveSetArgs, appleCertificateData, appleKeyProblem, appleKeySecretName, entraSecretName, environment, isRevoked, loadRecord } from "./identity-record.mjs";
import { defaultRunner, trimOneNewline } from "./runner.mjs";
import { adminKeychainService, createAdminGraph, mayHaveWorked, readAdminSecret } from "./admin-graph.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const GRAPH = "https://graph.microsoft.com/v1.0/";
const SUB = ["--subscription", SUBSCRIPTION];
const APPLE_TYPE = "#microsoft.graph.appleManagedIdentityProvider";
const DAY = 24 * 3600 * 1000;
const WARN_DAYS = 30;
// Entra's Apple client secret, generated from the key, lasts six months.
const APPLE_SECRET_MONTHS = 6;
const SLOTS = ["a", "b"];
// A renewal date up to this far past now is clock skew between the machine that wrote it and this one; further is a
// wrong tag. Five minutes, the same skew the gateway allows an ID token (Task 7 re-review Minor 2).
const SKEW_MS = 5 * 60 * 1000;

// Every line an alert or a check result can say, by check and result code. `{date}` is the only variable part, so the
// alert (a public issue) never carries an id, a key or an error text.
export const ALERT_PHRASES = {
  "graph-tenant": {
    ok: "az's current account is in this env's Ouro tenant",
    "wrong-tenant": "az's current account is not in this env's Ouro tenant; nothing else was checked",
    unrecorded: "identity-<env>.json records no tenant id; nothing else was checked",
    unreadable: "az's current account could not be read; nothing else was checked",
    "no-admin-app": "identity-<env>.json records no admin app, which --admin-app needs; nothing else was checked",
    "no-admin-secret": "the admin app's secret isn't in this machine's keychain; nothing else was checked",
  },
  "entra-client-secret": {
    ok: "the client secret Key Vault holds (its key-id tag) ends {date}",
    "ends-soon": "the client secret Key Vault holds (its key-id tag) ends {date}, within 30 days",
    ended: "the client secret Key Vault holds (its key-id tag) ended {date}",
    none: "the gateway app has no client secret",
    unidentified: "the credential Key Vault holds can't be identified on the gateway app",
    unrecorded: "identity-<env>.json records no gateway app",
    unreadable: "the gateway app could not be read",
  },
  "apple-secret-age": {
    ok: "renewed {date}; the client secret lasts until about {date}",
    "ends-soon": "renewed {date}; the client secret ends about {date}, within 30 days",
    ended: "renewed {date}; the client secret ended about {date}",
    unrecorded: "no renewal or upload date is recorded",
    future: "the recorded renewal date {date} is in the future",
    unreadable: "the renewal date could not be read",
  },
  // Both tenants bill to one Visual Studio subscription, which Azure turns off when its monthly credit is spent.
  "azure-credit": {
    ok: "the Azure subscription is on, its spending limit is on, and under half the month's credit is spent",
    off: "the Azure subscription is not on, so Ouro sign-in could stop working",
    low: "over half the month's Azure credit is spent; when it runs out, Azure turns the subscription off and Ouro sign-in could stop",
    "no-limit": "the Azure spending limit is off, so going over the monthly credit would be billed",
    unreadable: "the Azure subscription or its monthly-credit budget could not be read",
  },
  "apple-renewal": {
    renewed: "sent the other key slot on {date}",
    "resent-live": "the next key slot is revoked or missing; re-sent the live slot on {date}, and the renewal date is unchanged",
    "renewed-unrecorded": "sent the other key slot on {date}, but the renewal date could not be recorded",
    refused: "Graph refused the update; the renewal date is unchanged",
    unreached: "Microsoft couldn't be reached or didn't sign the check in, so Apple's key and the renewal date are unchanged",
    unclear: "the update failed partway, so Apple's key may or may not have changed; the renewal date is unchanged",
    "no-usable-slot": "neither key slot is usable; nothing was sent",
    "unverified-key": "a key slot doesn't match its recorded Key ID or import fingerprint; nothing was sent",
    unconfirmed: "Graph accepted the update, but the provider read back doesn't show the new key; the renewal date is unchanged",
    "live-unknown": "the Apple provider uses neither recorded key; nothing was sent",
    "not-outcome-a": "renewal runs only under outcome A; nothing was sent",
    unreadable: "failed before it finished; see the run log",
  },
  "apple-upload": {
    recorded: "recorded the upload on {date}",
    mismatch: "the Apple provider doesn't use that slot's key; nothing was recorded",
    "no-change": "that slot is already recorded as live, so no new upload is shown; nothing was recorded",
    "not-outcome-b": "records uploads only under outcome B or before the outcome is recorded; nothing was recorded",
    unreadable: "failed before it finished; see the run log",
  },
};

const OK_CODES = new Set(["ok", "renewed", "recorded"]);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const result = (check, code, dates = [], detail = undefined) => ({ check, ok: OK_CODES.has(code), code, dates, ...(detail ? { detail } : {}) });

export function phrase({ check, code, dates = [] }) {
  let index = 0;
  return (ALERT_PHRASES[check]?.[code] ?? ALERT_PHRASES[check]?.unreadable ?? "failed").replace(/\{date\}/g, () => dates[index++] ?? "?");
}

// The issue text: a heading with the env and the day, then one line per failing check. Built only from phrases.
export function alertText({ env, now, results }) {
  const lines = results.filter(({ ok }) => !ok).map((entry) => `- ${entry.check}: ${phrase(entry)}`);
  return `Identity checks for ${env === "prod" ? "prod" : "test"} failed on ${day(now)}.\n\n${lines.join("\n")}\n`;
}

// Key Vault's RBAC refusal says "Assignment: (not found)", so a refusal is checked first: a secret the identity may not
// read is unreadable, never missing, or the alert would ask for a new upload when a role is what's lacking.
const isNotFound = (error) => {
  const text = `${error?.stderr ?? ""} ${error?.message ?? ""}`;
  return !/Forbidden|not authorized|HTTP 403|\(403\)/i.test(text) && /NotFound|not found|HTTP 404|\(404\)/i.test(text);
};
const addMonths = (ms, months) => {
  const date = new Date(ms);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.getTime();
};

async function out(ctx, args, input) {
  return (await ctx.runner("az", args, input === undefined ? undefined : { input })).stdout ?? "";
}
async function azJson(ctx, args) {
  const text = (await out(ctx, args)).trim();
  return text ? JSON.parse(text) : null;
}
// Graph through az (the workflow's automation app), or through the admin app with --admin-app.
const graphGet = (ctx, path) => (ctx.admin ? ctx.admin.call("GET", `${GRAPH}${path}`) : azJson(ctx, ["rest", "--method", "get", "--url", `${GRAPH}${path}`]));
const graphPatch = (ctx, path, body) => (ctx.admin ? ctx.admin.call("PATCH", `${GRAPH}${path}`, body) : out(ctx, ["rest", "--method", "patch", "--url", `${GRAPH}${path}`, "--headers", "Content-Type=application/json", "--body", "@/dev/stdin"], body));

// Graph's refusal codes and the properties it may name, as the only words a refusal's log line may take from its answer.
// What they say is a clue, not a cause: a name Graph mentions need not be the property it refused.
const REFUSAL_CODES = new Set(["Request_BadRequest", "BadRequest", "InvalidRequest", "Request_ResourceNotFound", "Authorization_RequestDenied", "Forbidden", "NotSupported"]);
const REFUSAL_PROPERTIES = ["certificateData", "keyId", "developerId", "serviceId", "displayName", "clientId", "clientSecret"];
const REFUSAL_HINTS = [["base64-format", /base-?64/i], ["required-property", /\b(required|missing)\b/i], ["unsupported-operation", /\bnot (supported|allowed)\b|\bunsupported\b/i]];

// Reads the bounded start of a refused PATCH's error (Azure CLI stderr or the admin app's GraphError) into those words.
// Anything it can't place becomes `other` or nothing; the answer's own text is never returned.
function graphRefusalReason(error) {
  try {
    const stderr = typeof error?.stderr === "string" ? error.stderr.slice(0, 16384) : "";
    const admin = typeof error?.code === "string" ? `${error.message ?? ""}`.slice(0, 16384) : "";
    const text = stderr || admin;
    // A whole, valid JSON error object is decoded for its string fields; anything else falls back to the regexes.
    let decoded;
    try {
      const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1))?.error;
      if (!admin && parsed && typeof parsed === "object") decoded = parsed;
    } catch {
      decoded = undefined;
    }
    const field = (value) => (typeof value === "string" ? value : undefined);
    const rawCode = typeof error?.code === "string" ? error.code : (field(decoded?.code) ?? (decoded ? undefined : /"code"\s*:\s*"([^"]{1,2000})"/.exec(text)?.[1]));
    const message = admin ? text : (field(decoded?.message) ?? (decoded ? undefined : /"message"\s*:\s*"([^"]*)"/.exec(text)?.[1]));
    const partial = message ?? /"message"\s*:\s*"([\s\S]*)$/.exec(text)?.[1] ?? "";
    const mentions = REFUSAL_PROPERTIES.filter((name) => new RegExp(`\\b${name}\\b`, "i").test(text));
    const hint = REFUSAL_HINTS.find(([, pattern]) => pattern.test(partial))?.[0] ?? (message === undefined ? undefined : "unclassified");
    const parts = [
      rawCode === undefined ? undefined : `code ${rawCode.length <= 64 && REFUSAL_CODES.has(rawCode) ? rawCode : "other"}`,
      mentions.length ? `mentions ${mentions.join(", ")}` : undefined,
      hint ? `message hint ${hint}` : undefined,
    ].filter(Boolean);
    return parts.join("; ");
  } catch {
    return "";
  }
}

// Error text for the run log only: the command's own first line, with any accountId removed. Never for the alert.
function detailOf(ctx, error) {
  return ctx.redact(String(error?.message ?? error).split("\n")[0].slice(0, 300));
}

// --- Checks ------------------------------------------------------------------------------------------------------

async function checkTenant(ctx) {
  const expected = ctx.record.tenant?.id;
  if (!expected) return result("graph-tenant", "unrecorded");
  if (ctx.useAdmin) return checkAdminTenant(ctx, expected);
  try {
    const signedIn = (await out(ctx, ["account", "show", "--query", "tenantId", "-o", "tsv"])).trim();
    if (signedIn !== expected) {
      ctx.log(`az's current account is in tenant ${signedIn || "(none)"}, not ${ctx.record.tenant.name} (${expected}); sign in to it (az login --tenant ${expected} --allow-no-subscriptions) and run this again.`);
      return result("graph-tenant", "wrong-tenant");
    }
    return result("graph-tenant", "ok");
  } catch (error) {
    return result("graph-tenant", "unreadable", [], detailOf(ctx, error));
  }
}

// With --admin-app: the admin app's secret from the keychain, and a token for the record's tenant. The secret and the
// token stay in this process.
async function checkAdminTenant(ctx, expected) {
  const appId = ctx.record.adminApp?.appId;
  if (!appId) return result("graph-tenant", "no-admin-app");
  try {
    const secret = await readAdminSecret({ runner: ctx.runner, tenantId: expected, appId });
    if (!secret) {
      ctx.log(`The keychain has no ${adminKeychainService(expected)} item for app ${appId}; provision-identity.mjs --env ${ctx.env} makes one.`);
      return result("graph-tenant", "no-admin-secret");
    }
    const admin = createAdminGraph({ tenantId: expected, appId, secret, fetch: ctx.fetch, sleep: ctx.sleep });
    try {
      await admin.token();
    } catch (error) {
      if (error.code === "wrong-tenant") {
        ctx.log(detailOf(ctx, error));
        return result("graph-tenant", "wrong-tenant");
      }
      throw error;
    }
    ctx.admin = admin;
    return result("graph-tenant", "ok");
  } catch (error) {
    return result("graph-tenant", "unreadable", [], detailOf(ctx, error));
  }
}

// Judges the credential the gateway uses: the one whose keyId provision-identity.mjs tagged on the Key Vault secret
// when it wrote it, never simply the newest (Task 7 review I3). Only the secret's tags leave az: `--query tags` filters
// the output, though az itself still fetches the whole secret, value included, to apply the query.
async function checkEntraSecret(ctx) {
  const objectId = ctx.record.gatewayApp?.objectId;
  if (!objectId) return result("entra-client-secret", "unrecorded");
  try {
    let tags;
    try {
      tags = await azJson(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", entraSecretName(ctx.env), "--query", "tags", "-o", "json", ...SUB]);
    } catch (error) {
      if (isNotFound(error)) return result("entra-client-secret", "unidentified");
      throw error;
    }
    // passwordCredentials carry a hint (the secret's first characters); only keyId and endDateTime are used.
    const app = await graphGet(ctx, `applications/${objectId}?$select=passwordCredentials`);
    const credentials = app?.passwordCredentials ?? [];
    if (!credentials.length) return result("entra-client-secret", "none");
    const inUse = tags?.[KEY_ID_TAG] ? credentials.find(({ keyId }) => keyId === tags[KEY_ID_TAG]) : undefined;
    const ends = Date.parse(inUse?.endDateTime ?? "");
    if (!Number.isFinite(ends)) return result("entra-client-secret", "unidentified");
    if (ends <= ctx.now) return result("entra-client-secret", "ended", [day(ends)]);
    if (ends - ctx.now <= WARN_DAYS * DAY) return result("entra-client-secret", "ends-soon", [day(ends)]);
    return result("entra-client-secret", "ok", [day(ends)]);
  } catch (error) {
    return result("entra-client-secret", "unreadable", [], detailOf(ctx, error));
  }
}

// No date means no one can say when the Apple client secret ends. The run log (never the public alert) says how to
// make the date true: send the other key slot now and record that, never today's date for an older upload.
function appleUnrecorded(ctx) {
  const how = ctx.record.apple?.outcome === "A" ? "--renew-apple --admin-app" : "--show-apple-key --admin-app, upload the other slot's key in the Entra admin center, then --record-apple-upload <that slot> --admin-app";
  ctx.log(`apple-secret-age: ${appleActiveSecretName(ctx.env)} has no ${APPLE_RENEWED_TAG} tag. Fix: on the operator's machine run node hosted/infra/identity-checks.mjs --env ${ctx.env} ${how} (hosted/README.md, "The first upload record").`);
  return result("apple-secret-age", "unrecorded");
}

async function checkAppleAge(ctx) {
  try {
    let tags;
    try {
      tags = await azJson(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", appleActiveSecretName(ctx.env), "--query", "tags", "-o", "json", ...SUB]);
    } catch (error) {
      if (isNotFound(error)) return appleUnrecorded(ctx);
      throw error;
    }
    const renewed = Date.parse(tags?.[APPLE_RENEWED_TAG] ?? "");
    if (!Number.isFinite(renewed)) return appleUnrecorded(ctx);
    if (renewed > ctx.now + SKEW_MS) return result("apple-secret-age", "future", [day(renewed)]);
    const ends = addMonths(renewed, APPLE_SECRET_MONTHS);
    const dates = [day(renewed), day(ends)];
    if (ends <= ctx.now) return result("apple-secret-age", "ended", dates);
    if (ends - ctx.now <= WARN_DAYS * DAY) return result("apple-secret-age", "ends-soon", dates);
    return result("apple-secret-age", "ok", dates);
  } catch (error) {
    return result("apple-secret-age", "unreadable", [], detailOf(ctx, error));
  }
}

// --- Apple ---------------------------------------------------------------------------------------------------------

// The slot whose Key ID Graph's Apple provider holds now, or null.
async function liveSlot(ctx) {
  const apple = ctx.record.apple ?? {};
  let providerId = apple.providerId;
  if (!providerId) {
    const providers = (await graphGet(ctx, "identity/identityProviders"))?.value ?? [];
    providerId = providers.find((provider) => provider["@odata.type"] === APPLE_TYPE)?.id;
  }
  if (!providerId) return { providerId: null, slot: null };
  const provider = await graphGet(ctx, `identity/identityProviders/${providerId}`);
  const slot = SLOTS.find((candidate) => apple.keyIds?.[candidate] && apple.keyIds[candidate] === provider?.keyId) ?? null;
  return { providerId, slot };
}

// A slot's key, proven to be the key whose Key ID the record holds: { status: "ok", value }, or "missing" (never
// imported), "revoked" (plan ruling N2), or "unverified" (review C1: no recorded Key ID, a Key ID tag that differs,
// or key material that doesn't match the fingerprint taken at import). The value of a revoked slot, or of one whose
// Key ID tag doesn't match the record, is never asked for; az still fetches it to read the tags, and never prints it.
async function slotKey(ctx, slot) {
  const name = appleKeySecretName(slot, ctx.env);
  let tags;
  try {
    tags = await azJson(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "tags", "-o", "json", ...SUB]);
  } catch (error) {
    if (isNotFound(error)) return { status: "missing" };
    throw error;
  }
  if (isRevoked(tags)) return { status: "revoked" };
  const recordedKeyId = ctx.record.apple?.keyIds?.[slot];
  let problem = appleKeyProblem({ tags, recordedKeyId });
  if (problem) {
    ctx.log(`apple-renewal: slot ${slot}: ${problem}.`);
    return { status: "unverified" };
  }
  const value = trimOneNewline(await out(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", name, "--query", "value", "-o", "tsv", ...SUB]));
  problem = appleKeyProblem({ tags, recordedKeyId, value });
  if (problem) {
    ctx.log(`apple-renewal: slot ${slot}: ${problem}.`);
    return { status: "unverified" };
  }
  return { status: "ok", value };
}

async function renewApple(ctx) {
  const apple = ctx.record.apple ?? {};
  if (apple.outcome !== "A") return result("apple-renewal", "not-outcome-a");
  try {
    const { providerId, slot: live } = await liveSlot(ctx);
    if (!live) return result("apple-renewal", "live-unknown");
    const next = live === "a" ? "b" : "a";
    let send;
    let key = await slotKey(ctx, next);
    if (key.status === "ok") send = next;
    else if (key.status === "unverified") return result("apple-renewal", "unverified-key");
    else {
      key = await slotKey(ctx, live);
      if (key.status === "unverified") return result("apple-renewal", "unverified-key");
      if (key.status !== "ok") return result("apple-renewal", "no-usable-slot");
      send = live;
    }
    // Key Vault holds the whole PEM; Graph takes only its Base64 body (spike, 2026-10-11).
    const body = { "@odata.type": APPLE_TYPE, keyId: apple.keyIds[send], certificateData: appleCertificateData(key.value) };
    try {
      await graphPatch(ctx, `identity/identityProviders/${providerId}`, JSON.stringify(body));
    } catch (error) {
      const stderr = String(error?.stderr ?? "");
      const uncertainTransport = /reset|socket hang up|timed? out|timeout|broken pipe|closed|while (?:sending|reading)|serviceunavailable|internalservererror/i.test(`${stderr}\n${error?.message ?? ""}`);
      if (error?.unsent || error?.code === "no-connection" || (!error?.status && !uncertainTransport && !/\b(?:HTTP\s*)?[45]\d\d\b/i.test(stderr) && /^ERROR: (?:AADSTS\d+|User '[^'\n]*' does not exist in MSAL token cache|.*(?:failed to resolve|name resolution|nodename nor servname provided)[^\n]*graph\.microsoft\.com)/im.test(stderr))) {
        const host = String(error?.message ?? "").includes("login.microsoftonline.com") ? "login.microsoftonline.com" : "graph.microsoft.com";
        ctx.log(`apple-renewal: the update to slot ${send} wasn't sent. Check the connection and sign-in to ${host}, then run this again.`);
        return result("apple-renewal", "unreached");
      }
      // The message could be Graph's own words, so it isn't shown.
      if (uncertainTransport || mayHaveWorked(error)) {
        ctx.log(`apple-renewal: the PATCH of slot ${send} to graph.microsoft.com failed${error?.status ? ` with HTTP ${error.status}` : " without a clear answer"}, so it may or may not have worked. Run --show-apple-key to see which slot is in use.`);
        return result("apple-renewal", "unclear");
      }
      // Graph's error body is never passed on; only its status words or number, which can't hold the key,
      // and the fixed-vocabulary hints graphRefusalReason keeps.
      const status = /ERROR: ([A-Za-z ]{3,40})\(/.exec(`${error?.stderr ?? ""}`)?.[1]?.trim() ?? (error?.status ? `HTTP ${error.status}` : undefined);
      const reason = graphRefusalReason(error);
      const shown = [status, ...(reason ? [reason] : [])].filter(Boolean).join("; ");
      ctx.log(`apple-renewal: Graph did not accept the PATCH of slot ${send}${shown ? ` (${shown})` : ""}.`);
      return result("apple-renewal", "refused");
    }
    // Graph's 2xx is not enough: the provider read back must show the Key ID just sent.
    const shown = await graphGet(ctx, `identity/identityProviders/${providerId}`);
    if (shown?.keyId !== apple.keyIds[send]) {
      ctx.log(`apple-renewal: Graph accepted slot ${send}, but the provider reads back Key ID ${shown?.keyId ?? "(none)"}.`);
      return result("apple-renewal", "unconfirmed");
    }
    if (send === live) {
      // A re-send of the same key can't be shown to make a new client secret (plan ruling on alternating), so the
      // renewal date keeps counting from the last real renewal.
      ctx.log(`apple-renewal: slot ${next} is revoked or missing; re-sent live slot ${live} (Key ID ${apple.keyIds[live]}).`);
      return result("apple-renewal", "resent-live", [day(ctx.now)]);
    }
    ctx.log(`apple-renewal: Graph accepted slot ${send} (Key ID ${apple.keyIds[send]}), replacing slot ${live}.`);
    try {
      await out(ctx, appleActiveSetArgs(ctx.env, new Date(ctx.now).toISOString()), send);
    } catch (error) {
      return result("apple-renewal", "renewed-unrecorded", [day(ctx.now)], detailOf(ctx, error));
    }
    return result("apple-renewal", "renewed", [day(ctx.now)]);
  } catch (error) {
    return result("apple-renewal", "unreadable", [], detailOf(ctx, error));
  }
}

// Graph can't show an upload of the same key, so an upload counts only when it switched slots: the provider must now
// use this slot's Key ID, and the slot recorded as live must be the other one (review I2). The first record, when
// nothing is recorded yet, needs only the provider to show the slot.
async function recordUpload(ctx, slot) {
  if (ctx.record.apple?.outcome === "A") return result("apple-upload", "not-outcome-b");
  try {
    let recorded = null;
    try {
      recorded = trimOneNewline(await out(ctx, ["keyvault", "secret", "show", "--vault-name", VAULT, "--name", appleActiveSecretName(ctx.env), "--query", "value", "-o", "tsv", ...SUB]));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    if (recorded === slot) return result("apple-upload", "no-change");
    const { slot: live } = await liveSlot(ctx);
    if (live !== slot) return result("apple-upload", "mismatch");
    await out(ctx, appleActiveSetArgs(ctx.env, new Date(ctx.now).toISOString()), slot);
    ctx.log(`apple-upload: recorded slot ${slot} in ${appleActiveSecretName(ctx.env)}.`);
    return result("apple-upload", "recorded", [day(ctx.now)]);
  } catch (error) {
    return result("apple-upload", "unreadable", [], detailOf(ctx, error));
  }
}

// The Key ID the Apple provider uses and its recorded slot, as one line; ok only when it is a recorded slot.
async function showAppleKey(ctx) {
  const apple = ctx.record.apple ?? {};
  let providerId = apple.providerId;
  if (!providerId) providerId = ((await graphGet(ctx, "identity/identityProviders"))?.value ?? []).find((provider) => provider["@odata.type"] === APPLE_TYPE)?.id;
  if (!providerId) return { line: "apple-provider: the tenant has no Apple provider", ok: false };
  const keyId = (await graphGet(ctx, `identity/identityProviders/${providerId}`))?.keyId ?? null;
  const slot = SLOTS.find((candidate) => keyId && apple.keyIds?.[candidate] === keyId) ?? null;
  return { line: `apple-provider: Key ID ${keyId ?? "(none)"} (${slot ? `slot ${slot}` : "neither recorded slot"})`, ok: Boolean(slot) };
}

// az picks the sign-in from the subscription in the URL, so these two reads are the checks identity's.
async function checkAzureCredit(ctx) {
  const read = (path) => azJson(ctx, ["rest", "--method", "get", "--url", `https://management.azure.com/subscriptions/${SUBSCRIPTION}${path}`]);
  try {
    const { state, subscriptionPolicies } = await read("?api-version=2022-12-01");
    if (state !== "Enabled") return result("azure-credit", "off");
    const { properties } = await read("/providers/Microsoft.Consumption/budgets/monthly-credit?api-version=2023-05-01");
    const spent = properties.currentSpend.amount / properties.amount;
    if (!Number.isFinite(spent)) return result("azure-credit", "unreadable");
    if (spent >= 0.5) return result("azure-credit", "low");
    // A limit lifted for one billing month comes back when the next one starts, on the 24th. Allow Azure two days for it.
    const lifted = subscriptionPolicies.spendingLimit === "CurrentPeriodOff" && ![26, 27, 28].includes(new Date(ctx.now).getUTCDate());
    return result("azure-credit", lifted || subscriptionPolicies.spendingLimit === "On" ? "ok" : "no-limit");
  } catch (error) {
    return result("azure-credit", "unreadable", [], detailOf(ctx, error));
  }
}

// --- Entry -------------------------------------------------------------------------------------------------------

export async function runChecks({ env, renewApple: renew = false, recordAppleUpload, showAppleKey: show = false, adminApp = false, runner = defaultRunner, fetch = globalThis.fetch, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), recordDir = HERE, log = () => {} }) {
  environment(env);
  const record = loadRecord(env, recordDir);
  const accountId = record.ari?.accountId;
  const redact = (text) => (accountId ? String(text).split(accountId).join("<accountId>") : String(text));
  const ctx = { env, record, runner, fetch, sleep, useAdmin: adminApp, now: now(), log: (line) => log(redact(line)), redact };
  const results = [await checkTenant(ctx)];
  if (results[0].ok) {
    if (show) {
      try {
        const shown = await showAppleKey(ctx);
        ctx.log(shown.line);
        if (!shown.ok) return { ok: false, results, now: ctx.now, redact, shown: true };
      } catch (error) {
        ctx.log(`apple-provider: could not be read: ${detailOf(ctx, error)}`);
        return { ok: false, results, now: ctx.now, redact, shown: true };
      }
      return { ok: true, results, now: ctx.now, redact, shown: true };
    }
    if (recordAppleUpload) {
      results.push(await recordUpload(ctx, recordAppleUpload));
    } else {
      if (renew) results.push(await renewApple(ctx));
      results.push(await checkEntraSecret(ctx), await checkAppleAge(ctx));
      if (env === "prod") results.push(await checkAzureCredit(ctx));
    }
  }
  return { ok: results.every(({ ok }) => ok), results, now: ctx.now, redact };
}

export function parseFlags(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      env: { type: "string" },
      "renew-apple": { type: "boolean", default: false },
      "record-apple-upload": { type: "string" },
      "alert-file": { type: "string" },
      "admin-app": { type: "boolean", default: false },
      "show-apple-key": { type: "boolean", default: false },
    },
  });
  environment(values.env);
  if ([values["renew-apple"], values["record-apple-upload"] !== undefined, values["show-apple-key"]].filter(Boolean).length > 1) throw new Error("Run one action at a time: --renew-apple, --record-apple-upload or --show-apple-key.");
  if (values["record-apple-upload"] !== undefined && !SLOTS.includes(values["record-apple-upload"])) throw new Error("--record-apple-upload takes a or b.");
  return { env: values.env, renewApple: values["renew-apple"], recordAppleUpload: values["record-apple-upload"], alertFile: values["alert-file"], adminApp: values["admin-app"], showAppleKey: values["show-apple-key"] };
}

// The command line: one `ok` or `FAIL` line per check on stdout, and on failure one line on stderr and the alert file.
export async function main(argv, { runner = defaultRunner, fetch = globalThis.fetch, now = Date.now, recordDir = HERE, stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = {}) {
  let flags;
  try {
    flags = parseFlags(argv);
  } catch (error) {
    stderr(`identity-checks: ${error.message}\n`);
    return 1;
  }
  const outcome = await runChecks({ ...flags, runner, fetch, now, recordDir, log: (line) => stdout(`${line}\n`) });
  // --show-apple-key prints its own line; the tenant check's line only when it failed.
  if (outcome.shown) return outcome.ok ? 0 : 1;
  for (const entry of outcome.results) {
    stdout(`${entry.ok ? "ok" : "FAIL"} ${entry.check}: ${phrase(entry)}\n`);
    if (entry.detail) stdout(`   ${entry.detail}\n`);
  }
  if (outcome.ok) return 0;
  const failing = outcome.results.filter(({ ok }) => !ok).map((entry) => `${entry.check}: ${phrase(entry)}`);
  stderr(`identity-checks: ${failing.join("; ")}\n`);
  if (flags.alertFile) writeFileSync(flags.alertFile, alertText({ env: flags.env, now: outcome.now, results: outcome.results }));
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
