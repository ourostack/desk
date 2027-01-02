// Microsoft Graph as an Ouro tenant's admin app, ouro-identity-admin, with an app-only token (client credentials).
//
// Why: az's own Graph token is delegated, for the Azure CLI's first-party app, and holds no IdentityProvider.*,
// IdentityUserFlow.*, EventListener.* or Policy.ReadWrite.AuthenticationMethod scope. Entra refuses to consent them
// (AADSTS65002, first party to first party), so the Apple provider, the user flow and the email one-time-code policy
// can't be read or written through `az rest` (spike, 2026-10-11, Step 3). az's token does hold
// Application.ReadWrite.All and AppRoleAssignment.ReadWrite.All, so provision-identity.mjs creates this app with it and
// grants it Graph application roles; the calls az can't make go through here.
//
// The app's client secret lives only in the operator's macOS keychain, as generic password `ouro-identity-admin-<tenant
// id>` with the app id as its account. It is read through `security ... -w` into memory, written through `security -i`'s
// stdin, sent only in the token request's body, and never printed or passed as an argument. The access token stays in
// memory too.
import { fingerprint } from "../src/auth/seal.js";
import { trimOneNewline } from "./runner.mjs";

export const ADMIN_APP_NAME = "ouro-identity-admin";
// The Graph application roles the admin app needs, each for a call it makes: the Apple provider
// (IdentityProvider.ReadWrite.All); the user flow, its identity providers and its applications
// (EventListener.ReadWrite.All, as authenticationEventsFlows take; IdentityUserFlow.* is for B2C user flows and no
// call here uses it); the email one-time-code policy (Policy.ReadWrite.AuthenticationMethod); and app registrations, for
// a user flow's application link and the gateway's client-secret expiry (Application.ReadWrite.All).
export const ADMIN_ROLES = ["IdentityProvider.ReadWrite.All", "EventListener.ReadWrite.All", "Policy.ReadWrite.AuthenticationMethod", "Application.ReadWrite.All"];
export const adminKeychainService = (tenantId) => `ouro-identity-admin-${tenantId}`;

const LOGIN = "https://login.microsoftonline.com";
// Entra client secrets use these characters only; anything else is refused before it reaches `security -i`.
const SECRET_CHARS = /^[A-Za-z0-9~._-]+$/;

export class GraphError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    // The other scripts' not-found and retry checks read `stderr`.
    this.stderr = message;
  }
}

// The admin app's secret from the keychain, or null when there is no such item.
export async function readAdminSecret({ runner, tenantId, appId }) {
  try {
    const { stdout } = await runner("security", ["find-generic-password", "-s", adminKeychainService(tenantId), "-a", appId, "-w"]);
    const secret = trimOneNewline(stdout ?? "");
    return secret || null;
  } catch (error) {
    if (/specified item could not be found|exit 44\b/i.test(error?.stderr?.trim() || error?.message || "")) return null;
    throw error;
  }
}

// Stores (or replaces, -U) the admin app's secret, through stdin only, and reads it back.
export async function storeAdminSecret({ runner, tenantId, appId, secret }) {
  if (!SECRET_CHARS.test(secret)) throw new Error("The admin app's new client secret has characters a keychain command can't carry; nothing was stored.");
  await runner("security", ["-i"], { input: `add-generic-password -U -a ${appId} -s ${adminKeychainService(tenantId)} -w "${secret}"\n` });
  const stored = await readAdminSecret({ runner, tenantId, appId });
  if (!stored || fingerprint(stored) !== fingerprint(secret)) throw new Error(`The keychain item ${adminKeychainService(tenantId)} doesn't read back as the secret just stored.`);
}

const claimsOf = (token) => {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
};

// Graph through the admin app. `freshSecret` says this run just made the secret, so a refused secret is waited for;
// `freshRoles` says it just granted roles, so a token without every role, or a 403, is waited for. Both take effect
// after a delay. `fresh` sets both. A new secret also comes with a new role grant's wait, since a token can only show
// roles once it is issued.
// A token is fetched again a minute before it expires, and once when Graph answers 401.
const EXPIRY_MARGIN_MS = 60_000;
const CONNECT_TRIES = 6;
const CONNECT_WAIT_MS = 5_000;

// Whether a request failed before it had a connection to go out on. Several addresses may have been tried, and then all
// of them must have. A failure with a further cause of its own doesn't show that.
function unconnected(error) {
  if (!error || error.cause != null) return false;
  if (error.errors?.length) return error.errors.every(unconnected);
  return error.code === "UND_ERR_CONNECT_TIMEOUT" || error.syscall === "connect" || error.syscall === "getaddrinfo" ||
    (error.code === "ECONNRESET" && /before secure TLS connection was established/.test(error.message ?? ""));
}

// A timeout or throttling isn't a decision about the supplied credentials.
const refused = ({ status }) => status >= 400 && status < 500 && status !== 408 && status !== 429;
const LOST = "connection-lost";
const AZ_REFUSED = /^ERROR: (?:Bad Request|Unauthorized|Payment Required|Forbidden|Not Found|Method Not Allowed|Not Acceptable|Conflict|Gone|Length Required|Precondition Failed|Payload Too Large|Request Entity Too Large|Unsupported Media Type|Unprocessable Entity|Locked|Too Many Requests) *(?:\(|$)/i;
const AZ_SIGN_IN = /^ERROR: (?:AADSTS\d+|Please run 'az login'|User '[^'\n]*' does not exist in MSAL token cache)/i;
const AZ_SERVICE_REFUSAL = /^ERROR: \(?(?:BadRequest|Forbidden|Unauthorized|SecretNotFound|InvalidParameter|Conflict|AuthorizationFailed)(?:\)|$)/i;
const TRANSPORT_FAILURE = /(?:connection|socket) (?:reset|aborted|closed|lost|broken)|ECONNRESET|EPIPE|RemoteDisconnected|IncompleteRead|ProtocolError|closed (?:the )?connection|without (?:a )?response|socket hang up|timed? out|timeout|broken pipe|while (?:sending|reading)/i;
const SERVICE_FAILURE = /service\s*unavailable|internal\s*server\s*error|bad gateway|gateway time-out|(?:\bHTTP(?:\/[\d.]+)?\s*|\bStatus(?: code)?:\s*|^ERROR: )(?:5\d\d|408|429)\b/im;

// Only a CLI diagnostic, not a phrase inside Graph's response body, can show that a call was never sent.
export function azFailure(error) {
  const stderr = String(error?.stderr ?? "").trim();
  const diagnostic = stderr.match(/^ERROR: .*/im)?.[0] ?? "";
  const text = `${stderr}\n${error?.message ?? ""}\n${error?.code ?? ""}`;
  if (TRANSPORT_FAILURE.test(text) || SERVICE_FAILURE.test(text)) return "unclear";
  if (error?.status) return refused(error) ? "refused" : "unclear";
  if (/^ERROR: HTTP(?:\/[\d.]+)?\s*4\d\d\b/i.test(diagnostic)) return "refused";
  if (AZ_REFUSED.test(diagnostic) || AZ_SERVICE_REFUSAL.test(diagnostic) || /^ERROR: Resource '[^']+' does not exist/i.test(diagnostic)) return "refused";
  if (/\b(?:HTTP|Status:)\s*4\d\d\b/i.test(stderr)) return "unclear";
  if (AZ_SIGN_IN.test(diagnostic)) return "sign-in";
  if (/^ERROR: .*graph\.microsoft\.com/i.test(diagnostic) && /failed to resolve|name resolution|nodename nor servname provided|getaddrinfo failed/i.test(diagnostic)) return "dns";
  return "unclear";
}

// Whether a call may have worked although it failed, so it can't be sent again. `error` is a GraphError or az's failure;
// anything else shows nothing about what Graph did.
export function mayHaveWorked(error) {
  if (error?.unsent) return false;
  if (error instanceof GraphError) return error.status ? !refused(error) : error.code === LOST;
  return azFailure(error) === "unclear";
}

export const MAY_HAVE_WORKED = "The change may or may not have been made. Check before running this again.";

// Without the failure's own text, which other checks could take for Graph's answer.
function lost(url, method) {
  const { host } = new URL(url);
  const change = method !== "GET" && !url.startsWith(LOGIN);
  return new GraphError(change ? `The connection to ${host} failed partway through a ${method}. ${MAY_HAVE_WORKED}` : `The connection to ${host} failed before it answered. Run this again.`, { code: LOST });
}

export function createAdminGraph({ tenantId, appId, secret, fetch: request, sleep, fresh = () => false, freshSecret = fresh, freshRoles = fresh, tries = 20, waitMs = 15_000, now = Date.now }) {
  const freshAny = () => freshSecret() || freshRoles();
  let cached = null;
  let expiresAt = 0;

  // A request that never got connected did nothing, so even a POST is sent again. After any other failure it may have
  // arrived, so it isn't. Only reads can follow a redirect.
  async function fetch(url, options) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await request(url, options.method === "GET" ? options : { ...options, redirect: "manual" });
      } catch (error) {
        if (!unconnected(error?.cause)) throw lost(url, options.method);
        // Without the code: the other scripts would take ENOTFOUND for something Graph doesn't have.
        if (attempt >= CONNECT_TRIES) throw new GraphError(`${new URL(url).host} couldn't be reached. Check this machine's connection, then run this again.`, { code: "no-connection" });
        await sleep(CONNECT_WAIT_MS);
      }
    }
  }

  async function requestToken() {
    const body = new URLSearchParams({ client_id: appId, client_secret: secret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" });
    const response = await fetch(`${LOGIN}/${tenantId}/oauth2/v2.0/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
    const answer = await response.json().catch(() => ({}));
    if (response.ok && answer.access_token) expiresAt = now() + Number(answer.expires_in ?? 3599) * 1000 - EXPIRY_MARGIN_MS;
    if (!response.ok || !answer.access_token) {
      // Entra's error description names the app and the request, never the secret.
      const code = answer.error ?? `HTTP ${response.status}`;
      throw new GraphError(`The ${ADMIN_APP_NAME} app could not sign in to tenant ${tenantId} at ${new URL(LOGIN).host}: ${code}: ${String(answer.error_description ?? "").split("\n")[0].slice(0, 200)}`, { status: response.status, code });
    }
    return answer.access_token;
  }

  async function token({ refresh = false } = {}) {
    if (cached && !refresh && now() < expiresAt) return cached;
    for (let attempt = 0; ; attempt += 1) {
      let candidate;
      try {
        candidate = await requestToken();
      } catch (error) {
        // A new client secret is refused (AADSTS7000215, invalid_client), and a new service principal not found
        // (AADSTS700016, unauthorized_client), until Entra has it everywhere.
        const waitable = error.code === "invalid_client" ? freshSecret() : error.code === "unauthorized_client" && freshAny();
        if (waitable && refused(error) && attempt < tries) {
          await sleep(waitMs);
          continue;
        }
        throw error;
      }
      const claims = claimsOf(candidate);
      if (claims.tid !== tenantId) throw new GraphError(`The ${ADMIN_APP_NAME} token is for tenant ${claims.tid ?? "(none)"}, not ${tenantId}; nothing was called.`, { code: "wrong-tenant" });
      const missing = ADMIN_ROLES.filter((role) => !(claims.roles ?? []).includes(role));
      if (missing.length && freshAny() && attempt < tries) {
        await sleep(waitMs);
        continue;
      }
      if (missing.length) throw new GraphError(`The ${ADMIN_APP_NAME} app's token lacks ${missing.join(", ")}; grant them (provision-identity.mjs does) and run this again.`, { code: "missing-roles" });
      cached = candidate;
      return cached;
    }
  }

  // One Graph call. `body` is the request's JSON text. Resolves with the parsed answer, or null for an empty one.
  // A failure names the method, the path and Graph's error code and message, never the request body.
  async function call(method, url, body) {
    const path = new URL(url).pathname.replace(/^\/v1\.0\//, "");
    const verb = method.toUpperCase();
    const change = verb !== "GET";
    let refreshed401 = false;
    for (let attempt = 0, refresh = false; ; attempt += 1) {
      // Without a token this call isn't sent, and one sent before it was refused.
      const bearer = await token({ refresh }).catch((error) => {
        throw Object.assign(error, { unsent: true });
      });
      const response = await fetch(url, { method: verb, headers: { Authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body }) });
      const text = await response.text().catch(() => {
        throw lost(url, verb);
      });
      if (response.ok) {
        if (!text.trim()) return null;
        try {
          return JSON.parse(text);
        } catch {
          throw new GraphError(`${new URL(url).host} answered a ${verb} of ${path} with something that isn't JSON. ${change ? MAY_HAVE_WORKED : "Run this again."}`, { code: LOST });
        }
      }
      // An expired or revoked token: fetch a new one and try once more.
      if (response.status === 401 && !refreshed401) {
        refreshed401 = true;
        refresh = true;
        continue;
      }
      refresh = response.status === 403;
      // A role granted moments ago may not be in effect yet.
      if (response.status === 403 && freshAny() && attempt < tries) {
        await sleep(waitMs);
        continue;
      }
      let error = {};
      try {
        error = JSON.parse(text).error ?? {};
      } catch {
        error = {};
      }
      const unsure = change && !refused(response) ? ` (${new URL(url).host}). ${MAY_HAVE_WORKED}` : "";
      throw new GraphError(`graph ${verb} ${path} failed: HTTP ${response.status} ${error.code ?? ""}: ${String(error.message ?? "").split("\n")[0].slice(0, 300)}${unsure}`, { status: response.status, code: error.code });
    }
  }

  return { token, call, appId, tenantId };
}
