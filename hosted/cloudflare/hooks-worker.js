// Cloudflare Worker for the Hosted Desk webhook receiver (`ouro-desk-hooks`), backed by Cloudflare D1 (`env.DESK_DB`).
// Replaces the always-on Azure Container App + Azure Table Storage with sub-10ms edge execution and zero idle cost.
import { randomBytes } from "node:crypto";
import { workerD1Client } from "../src/d1-client.js";
import { Conflict, EVENT_ID, HooksStoreError, KEPT_HEADERS, MAX_BODY_BYTES, newEventId } from "../src/hooks/core.js";
import { createHooksD1Store } from "../src/hooks/d1-store.js";
import { githubIdentity } from "../src/hooks/identity.js";
import { hooksKey, newServerSecret, newStandardSecret, openSecret, sealSecret } from "../src/hooks/seal.js";
import { resolveVerify, verify } from "../src/hooks/verify.js";
import { isSet, keySetting, readGithubAccounts } from "../src/identity-config.js";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOOK_ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_LIMIT = 100;
const MANAGEMENT_BODY_LIMIT = 16 * 1024;
const HEADER_VALUE_MAX = 1024;
const NOT_FOUND = { code: "hook-not-found", error: "not found" };

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function headersObject(headers) {
  const out = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function keptHeaders(headersObj) {
  const kept = {};
  for (const name of KEPT_HEADERS) {
    if (typeof headersObj[name] === "string") kept[name] = headersObj[name].slice(0, HEADER_VALUE_MAX);
  }
  return kept;
}

function secretFor(spec, given) {
  if (spec.secretFrom === "none") return given === undefined ? { secret: null, show: false } : { code: "secret-unexpected", error: "a hook with verify none has no secret; leave secret out" };
  if (spec.secretFrom === "server") {
    if (given !== undefined) return { code: "secret-unexpected", error: `verify ${spec.preset} makes its own secret and shows it once; leave secret out` };
    return { secret: spec.scheme === "standard" ? newStandardSecret() : newServerSecret(), show: true };
  }
  if (typeof given !== "string" || given.length < 1 || given.length > 1024 || /\s/.test(given)) {
    return { code: "secret-required", error: `verify ${spec.preset} needs the signing secret the sender shows you, as "secret" (1 to 1024 characters, no spaces)` };
  }
  return { secret: given, show: false };
}

async function readBoundedBytes(request, limit) {
  if (Number(request.headers.get("content-length")) > limit) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(Buffer.from(step.value));
  }
  return Buffer.concat(chunks, size);
}

export function createHooksWorkerHandler({ store: injectedStore, identity: injectedIdentity, now = Date.now, fetch = globalThis.fetch } = {}) {
  const ensured = new WeakSet();

  async function resolveDeps(env) {
    const store = injectedStore ?? createHooksD1Store({ client: workerD1Client(env.DESK_DB) });
    if (!injectedStore && !ensured.has(env.DESK_DB)) {
      await store.ensure();
      ensured.add(env.DESK_DB);
    }
    const clientKey = keySetting(env, "DESK_CLIENT_KEY");
    if (!clientKey) throw new Error("DESK_CLIENT_KEY is not set");
    const accounts = readGithubAccounts(env);
    const identity = injectedIdentity ?? githubIdentity({ accounts, fetch });
    const publicUrl = (isSet(env.DESK_HOOKS_PUBLIC_URL) ? env.DESK_HOOKS_PUBLIC_URL.trim() : "https://hooks.ouro.bot").replace(/\/+$/, "");
    return { store, identity, key: hooksKey(clientKey), publicUrl };
  }

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        return new Response("ok", { status: 200, headers: { "content-type": "text/plain", "x-desk-version": env.DESK_VERSION ?? "unknown" } });
      }

      try {
        const { store, identity, key, publicUrl } = await resolveDeps(env);

        // ── Receiving (unauthenticated; signature checked on raw bytes) ──
        const receiveMatch = request.method === "POST" ? /^\/hooks\/([^/]+)$/.exec(pathname) : null;
        if (receiveMatch) {
          const raw = await readBoundedBytes(request, MAX_BODY_BYTES);
          if (raw === null) return json(413, { code: "body-too-large", error: `the body is over ${MAX_BODY_BYTES} bytes` });
          const id = decodeURIComponent(receiveMatch[1]);
          const hook = HOOK_ID.test(id) ? await store.hookById(id) : null;
          if (!hook) return json(404, NOT_FOUND);
          const at = now();
          const reqHeaders = headersObject(request.headers);
          const secret = hook.sealedSecret ? openSecret(key, hook.sealedSecret) : null;
          const checked = verify(hook.verify, secret, reqHeaders, raw, at);
          if (!checked.ok) {
            await store.noteRejection(hook.id, checked.reason, at).catch(() => {});
            return json(401, { code: "signature-refused", error: `refused: ${checked.reason}` });
          }
          const outcome = await store.addEvent(hook.id, {
            eventId: newEventId(at),
            receivedAt: at,
            deliveryId: checked.deliveryId,
            headers: keptHeaders(reqHeaders),
            body: raw,
          });
          return json(outcome === "duplicate" ? 200 : 202, outcome === "duplicate" ? { accepted: true, duplicate: true } : { accepted: true });
        }

        // ── Management and polling routes (signed in) ──
        const noStore = { "cache-control": "no-store" };
        const requireSignedIn = async () => {
          const who = await identity(request.headers.get("authorization"));
          if (who.status) {
            return {
              response: json(who.status, { code: who.status === 503 ? "identity-unavailable" : "identity-refused", error: who.error }, noStore),
            };
          }
          return { accountId: who.accountId };
        };

        if (request.method === "POST" && pathname === "/hooks") {
          const auth = await requireSignedIn();
          if (auth.response) return auth.response;
          const raw = await readBoundedBytes(request, MANAGEMENT_BODY_LIMIT);
          if (raw === null) return json(413, { code: "body-too-large", error: `the body is over ${MANAGEMENT_BODY_LIMIT} bytes` }, noStore);
          let body;
          try {
            body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
          } catch {
            return json(400, { code: "body-not-json", error: "the body is not valid JSON" }, noStore);
          }
          const { name, verify: verifyName, secret: given } = body ?? {};
          if (typeof name !== "string" || !NAME.test(name)) {
            return json(400, { code: "hook-name-invalid", error: "name must be 1 to 40 lower-case letters, digits and hyphens, starting with a letter or digit" }, noStore);
          }
          let spec;
          try {
            spec = resolveVerify(verifyName ?? "standard");
          } catch (error) {
            return json(400, { code: "verification-invalid", error: `${error.message}; use standard, svix, resend, clerk, stripe, github, sentry, linear or none` }, noStore);
          }
          const made = secretFor(spec, given);
          if (made.error) return json(400, { code: made.code, error: made.error }, noStore);
          const id = randomBytes(16).toString("base64url");
          try {
            await store.createHook({
              accountId: auth.accountId,
              name,
              id,
              verify: spec,
              sealedSecret: made.secret === null ? null : sealSecret(key, made.secret),
              createdAt: now(),
            });
          } catch (error) {
            if (error instanceof Conflict) {
              return json(409, { code: "hook-conflict", error: `a hook named ${name} already exists; delete it first or pick another name` }, noStore);
            }
            throw error;
          }
          return json(201, { name, url: `${publicUrl}/hooks/${id}`, verify: spec.preset, ...(made.show ? { secret: made.secret } : {}) }, noStore);
        }

        if (request.method === "GET" && pathname === "/hooks") {
          const auth = await requireSignedIn();
          if (auth.response) return auth.response;
          const hooks = await store.listHooks(auth.accountId);
          const listed = [];
          for (const hook of hooks) {
            listed.push({
              name: hook.name,
              verify: hook.verify.preset,
              createdAt: hook.createdAt,
              lastEventAt: hook.lastEventAt,
              pending: await store.pending(hook.id),
              lastRejection: hook.lastRejection,
            });
          }
          return json(200, listed, noStore);
        }

        const deleteHookMatch = request.method === "DELETE" ? /^\/hooks\/([^/]+)$/.exec(pathname) : null;
        if (deleteHookMatch) {
          const auth = await requireSignedIn();
          if (auth.response) return auth.response;
          const name = decodeURIComponent(deleteHookMatch[1]);
          const hook = NAME.test(name) ? await store.hookByName(auth.accountId, name) : null;
          if (!hook) return json(404, { code: "hook-not-found", error: `no hook named ${JSON.stringify(name)}; hooks list shows yours` }, noStore);
          await store.deleteHook(auth.accountId, hook.name);
          return new Response(null, { status: 204, headers: noStore });
        }

        const listEventsMatch = request.method === "GET" ? /^\/hooks\/([^/]+)\/events$/.exec(pathname) : null;
        if (listEventsMatch) {
          const auth = await requireSignedIn();
          if (auth.response) return auth.response;
          const rawLimit = url.searchParams.get("limit");
          const limit = rawLimit === null ? 50 : Number(rawLimit);
          if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
            return json(400, { code: "event-limit-invalid", error: `limit must be a whole number from 1 to ${MAX_LIMIT}` }, noStore);
          }
          const name = decodeURIComponent(listEventsMatch[1]);
          const hook = NAME.test(name) ? await store.hookByName(auth.accountId, name) : null;
          if (!hook) return json(404, { code: "hook-not-found", error: `no hook named ${JSON.stringify(name)}; hooks list shows yours` }, noStore);
          const { events, expired } = await store.listEvents(hook.id, { limit, now: now() });
          return json(200, { events: events.map((event) => ({ ...event, body: event.body.toString("base64") })), expired }, noStore);
        }

        const deleteEventMatch = request.method === "DELETE" ? /^\/hooks\/([^/]+)\/events\/([^/]+)$/.exec(pathname) : null;
        if (deleteEventMatch) {
          const auth = await requireSignedIn();
          if (auth.response) return auth.response;
          const name = decodeURIComponent(deleteEventMatch[1]);
          const eventId = decodeURIComponent(deleteEventMatch[2]);
          const hook = NAME.test(name) ? await store.hookByName(auth.accountId, name) : null;
          if (!hook) return json(404, { code: "hook-not-found", error: `no hook named ${JSON.stringify(name)}; hooks list shows yours` }, noStore);
          const gone = EVENT_ID.test(eventId) && (await store.deleteEvent(hook.id, eventId));
          if (!gone) {
            return json(404, { code: "event-not-found", error: `no pending event ${JSON.stringify(eventId)} on ${hook.name}; it may already be acknowledged` }, noStore);
          }
          return new Response(null, { status: 204, headers: noStore });
        }

        return json(404, NOT_FOUND);
      } catch (error) {
        if (error instanceof HooksStoreError) {
          return json(
            503,
            { code: "storage-unavailable", error: "storage is unavailable; try again shortly" },
            error.retryAfter ? { "retry-after": String(error.retryAfter) } : {},
          );
        }
        return json(500, { code: "internal-error", error: "internal error" });
      }
    },
  };
}

export default createHooksWorkerHandler();
