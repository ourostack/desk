// The gateway's HTTP surface: the MCP SDK's OAuth endpoints for Claude, the
// consent form's target and the GitHub sign-in callback, a health check, and /mcp, which relays each
// authenticated MCP request to a Desk child unchanged. With the Ouro tenant configured (`entra` and `invites`),
// also the tenant's sign-in callback and the invite pages; without it, none of those routes exist.
import express from "express";
import { fileURLToPath } from "node:url";
import { mcpAuthRouter, createOAuthMetadata, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { githubCallbackHandler } from "./auth/github.js";
import { entraCallbackHandler, inviteHandlers } from "./auth/entra.js";
import { consentHandler } from "./auth/provider.js";
import { page, sendPage } from "./auth/pages.js";

// How long one deep check's result is served before the next is run.
export const DEEP_HEALTH_TTL_MS = 10_000;
// The account id the deep check reads when no account is mapped, only to show that the store answers.
const PROBE_ACCOUNT = "healthz-probe";
// Absent in a Worker, which serves these files itself before it runs any code.
const PUBLIC_DIR = import.meta.url && fileURLToPath(new URL("../public/", import.meta.url));

// The deep health check (GET /healthz/deep): whether the Ouro tenant's discovery document has loaded and still names
// the expected issuer (`discovery`), whether the accounts store answers a read (`store`), and whether every account
// the legacy mapping and GitHub fallback name exists (`legacy-account`). The deploy workflow polls it after each
// deploy; with no mapped account at all it fails `legacy-account` too, because an empty mapping would refuse Ari's
// existing connector at deploy. It is never the Container App's startup or liveness probe (those stay on /healthz), so a store or
// ciamlogin.com outage never restarts the gateway. Its result is cached for `ttlMs` and concurrent callers share one
// run, so calling it can't drive store traffic. `check()` returns `{ ok, failing }`, `failing` being check names only.
export function createDeepHealth({ discovery, store, accountIds = [], ttlMs = DEEP_HEALTH_TTL_MS, now = () => performance.now() }) {
  let last = null;
  let running = null;

  async function run() {
    const failing = [];
    if (!discovery.ready() || discovery.mismatch()) failing.push("discovery");
    let storeFailed = false;
    let missing = false;
    for (const accountId of accountIds.length ? accountIds : [PROBE_ACCOUNT]) {
      try {
        const row = await store.getAccount(accountId);
        if (row === null && accountId !== PROBE_ACCOUNT) missing = true;
      } catch {
        storeFailed = true;
        break;
      }
    }
    if (storeFailed) failing.push("store");
    else if (missing || accountIds.length === 0) failing.push("legacy-account");
    return { ok: failing.length === 0, failing };
  }

  return {
    async check() {
      if (last && now() - last.at < ttlMs) return last.result;
      if (!running) {
        const at = now();
        running = run().then(
          (result) => {
            last = { at, result };
            running = null;
            return result;
          },
          () => {
            running = null;
            return { ok: false, failing: ["store"] };
          },
        );
      }
      return running;
    },
  };
}

// The routes that write nothing, which test/read-only-routes.test.js proves by serving each one with every store
// recording its calls. The census reads this list as their read-only evidence.
export const READ_ONLY_ROUTES = ["USE /assets", "GET /favicon.svg", "GET /healthz", "GET /healthz/deep", "ALL /authorize", "ALL /oauth/consent"];

// `unavailable`, when set, is the reason the gateway cannot sign anyone in
// or start Desk yet: /authorize and /mcp answer 503 with it while the rest
// (health, metadata) keeps working.
//
// `deepHealth` is createDeepHealth's, with the Ouro tenant and accounts configured; without them /healthz/deep
// answers ok, as there is nothing deeper to check.
export function createApp({ provider, relay, githubCallback, issuer, resource, unavailable, entra, invites, deepHealth, log = provider.log }) {
  const app = express();
  // Container Apps terminates TLS one hop in front of the app; the SDK's
  // rate limiters read the client address from X-Forwarded-For.
  app.set("trust proxy", 1);
  // One line per request, so the logs show who keeps the app awake: Container Apps keeps a replica while requests
  // arrive within its 300 s scale-down cooldown. The path drops its query (OAuth codes and states travel there) and
  // any segment that looks like a token: 16 or more characters with a digit, capital or underscore, such as an
  // invite's (/invite/<token>), and never a route name like oauth-authorization-server.
  app.use((req, res, next) => {
    const started = Date.now();
    // "close", not "finish": a caller that gave up before its answer is the one worth seeing.
    res.on("close", () => {
      const agent = String(req.get("user-agent") ?? "").slice(0, 160);
      // Azure's own probes hit /healthz every 30 s from inside the environment and never keep a replica; skip them.
      if (agent.startsWith("kube-probe/") && res.statusCode < 300) return;
      // originalUrl, not path: a router mounted with app.use(prefix) has removed its prefix from req.path by now.
      const path = req.originalUrl.split("?")[0].split("/").map((segment) => (segment.length >= 16 && /[0-9A-Z_]/.test(segment) ? "<redacted>" : segment)).join("/");
      log(`request ${req.method} ${path} ${res.writableFinished ? res.statusCode : "gave-up"} ${Date.now() - started}ms ua=${JSON.stringify(agent)}`);
    });
    next();
  });
  if (PUBLIC_DIR) {
    app.use("/assets", express.static(`${PUBLIC_DIR}assets`, {
      index: false,
      dotfiles: "deny",
      maxAge: "1h",
      setHeaders: (res) => res.setHeader("x-content-type-options", "nosniff"),
    }));
    app.get("/favicon.svg", (_req, res) => {
      res.setHeader("x-content-type-options", "nosniff");
      res.sendFile("favicon.svg", { root: PUBLIC_DIR, maxAge: "1h" });
    });
  }

  app.get("/healthz", (_req, res) => res.type("text").send("ok"));
  app.get("/healthz/deep", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    const { ok, failing } = deepHealth ? await deepHealth.check() : { ok: true, failing: [] };
    if (!ok) res.setHeader("x-desk-error-code", "health-check-failed");
    res.status(ok ? 200 : 503).type("text").send(ok ? "ok" : `failing: ${failing.join(", ")}`);
  });

  if (unavailable) {
    app.all(["/authorize", "/oauth/consent"], (_req, res) => sendPage(res, page(503, unavailable, undefined, "gateway-unavailable")));
  }

  const routerOptions = {
    provider,
    issuerUrl: new URL(issuer),
    resourceServerUrl: new URL(resource),
    scopesSupported: ["desk"],
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  };
  // The authorization-server metadata is the SDK's plus what the SDK cannot
  // say, served ahead of its router. `offline_access` is granted like `desk`
  // (every client already gets a refresh token); ChatGPT asks for refresh
  // tokens only when the server lists it. The protected-resource metadata
  // keeps `desk` alone, because offline_access is not a scope of the resource.
  // Clients may use an https URL to their metadata document as their id.
  const authorizationServerMetadata = {
    ...createOAuthMetadata(routerOptions),
    scopes_supported: ["desk", "offline_access"],
    client_id_metadata_document_supported: true,
  };
  app.use("/.well-known/oauth-authorization-server", metadataHandler(authorizationServerMetadata));
  app.use(mcpAuthRouter(routerOptions));
  app.post("/oauth/consent", express.urlencoded({ extended: false, limit: "16kb" }), consentHandler(provider, { issuer }));
  app.get("/oauth/github/callback", githubCallbackHandler({ githubCallback }));
  if (entra) app.get("/oauth/entra/callback", entraCallbackHandler(entra, { log }));
  if (invites) {
    const handlers = inviteHandlers(invites);
    app.get("/invite/:token", handlers.landing);
    app.get("/invite", handlers.page);
  }

  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(resource));
  app.all(
    "/mcp",
    requireBearerAuth({ verifier: provider, resourceMetadataUrl }),
    express.json({ limit: "4mb" }),
    (req, res) => {
      if (unavailable) {
        return res.status(503).json({ jsonrpc: "2.0", error: { code: -32000, message: unavailable, data: { code: "gateway-unavailable" } }, id: null });
      }
      return relay.handle(req, res, req.auth);
    },
  );

  app.use((error, _req, res, next) => {
    if (!res.headersSent) {
      const code = error?.type === "entity.too.large" ? "body-too-large"
        : error?.type === "entity.parse.failed" ? "body-not-json"
        : Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 ? "body-unreadable"
        : "gateway-error";
      res.setHeader("x-desk-error-code", code);
    }
    next(error);
  });
  app.use((_req, res, next) => {
    res.setHeader("x-desk-error-code", "route-not-found");
    next();
  });

  return app;
}
