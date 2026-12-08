// Cloudflare Worker + Durable Object Container router for Hosted Desk (`ouro-desk-hosted`).
// Runs the exact `hosted/Dockerfile` gateway on scale-to-zero Cloudflare Containers (bills active seconds only)
// and forwards SIGTERM on idle alarm so unpushed desk commits flush cleanly to Git before sleep.
import { DurableObject } from "cloudflare:workers";

const CONTAINER_PORT = 8080;
const SLEEP_AFTER_MS = 10 * 60 * 1000;
const READY_TIMEOUT_MS = 45_000;

const FORWARDED_ENV_KEYS = [
  "DESK_PUBLIC_URL",
  "DESK_SIGNING_KEY",
  "DESK_SIGNING_KEY_PREVIOUS",
  "DESK_SIGNING_KEY_PREVIOUS_UNTIL",
  "DESK_CLIENT_KEY",
  "DESK_APP_ID",
  "DESK_APP_KEY_PEM",
  "DESK_APP_CLIENT_ID",
  "DESK_APP_CLIENT_SECRET",
  "DESK_REPO",
  "DESK_ALLOWED_LOGINS",
  "DESK_REDIRECTS",
  "DESK_MULTI_TENANT",
  "DESK_SHADOW_DESK_DIR",
  "DESK_D1_DATABASE_ID",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "DESK_ENTRA_TENANT_ID",
  "DESK_ENTRA_SUBDOMAIN",
  "DESK_ENTRA_CLIENT_ID",
  "DESK_ENTRA_CLIENT_SECRET",
  "DESK_ACCOUNTS_ENDPOINT",
  "DESK_GITHUB_SIGNIN",
  "DESK_GITHUB_ACCOUNTS",
  "DESK_GITHUB_LOGINS",
  "DESK_LEGACY_CUTOFF",
];

function containerEnv(env) {
  const out = {
    NODE_ENV: "production",
    PORT: String(CONTAINER_PORT),
    DESK_PLUGIN_DIR: "/app/plugins/desk",
    DESK_CLONE_DIR: "/data/desk",
  };
  for (const key of FORWARDED_ENV_KEYS) {
    if (typeof env[key] === "string" && env[key].length > 0) out[key] = env[key];
  }
  return out;
}

export class DeskGatewayContainer extends DurableObject {
  async ensureReady() {
    const container = this.ctx.container;
    const tcp = container.getTcpPort(CONTAINER_PORT);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let lastError = "container not ready";
    while (Date.now() < deadline) {
      if (!container.running) {
        try {
          container.start({ enableInternet: true, env: containerEnv(this.env) });
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          await new Promise((resolve) => setTimeout(resolve, 400));
          continue;
        }
      }
      try {
        const probe = await tcp.fetch("http://container/healthz");
        if (probe.ok) {
          await this.ctx.storage.setAlarm(Date.now() + SLEEP_AFTER_MS);
          return tcp;
        }
        lastError = `healthz HTTP ${probe.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    throw new Error(`Hosted Desk container did not pass /healthz: ${lastError}`);
  }

  async alarm() {
    if (this.ctx.container?.running) {
      // SIGTERM triggers hosted/src/main.js's graceful shutdown, pushing unpushed desk commits before exit.
      this.ctx.container.signal(15);
    }
  }

  async fetch(request) {
    try {
      const tcp = await this.ensureReady();
      // Cloudflare Container TCP ports accept plain HTTP inside the private VM link;
      // rewrite the incoming https:// URL to http:// while preserving host, path, headers, and body.
      const upstream = new URL(request.url);
      upstream.protocol = "http:";
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-proto", "https");
      return await tcp.fetch(new Request(upstream.toString(), {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        redirect: "manual",
      }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return new Response(`Hosted Desk container unavailable: ${reason}`, { status: 503, headers: { "content-type": "text/plain" } });
    }
  }
}

export default {
  async fetch(request, env) {
    const id = env.DESK_GATEWAY.idFromName("primary");
    const stub = env.DESK_GATEWAY.get(id);
    return stub.fetch(request);
  },
};
