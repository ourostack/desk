// Cloudflare Worker + Durable Object Container router for Hosted Desk (`ouro-desk-hosted`).
// Runs the gateway on scale-to-zero Cloudflare Containers (bills active seconds only), with the code this Worker was deployed with, and
// serves the read-only public front door (`GET /`) and the pages' assets (wrangler.jsonc) at the edge without waking the container.
import { DurableObject } from "cloudflare:workers";
import { landingPage, PAGE_HEADERS } from "../src/auth/pages.js";
import { memberAt, settingsFor } from "./crews.js";
import { answerPerson, createGateway, isPerson, notReady } from "./gateway.js";

export class DeskGatewayContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.gateway = createGateway({ container: ctx.container, storage: ctx.storage, env: settingsFor(ctx.id.name, env) });
    if (ctx.container.running) this.gateway.keep();
  }

  fetch(request) {
    return this.gateway.fetch(request);
  }

  alarm() {
    return this.gateway.alarm();
  }
}

export function frontDoorResponse(env) {
  const issuer = (env.DESK_PUBLIC_URL || "https://desk.ouro.bot").replace(/\/+$/, "");
  const resource = `${issuer}/mcp`;
  const appReady = Boolean(env.DESK_APP_ID && (env.DESK_APP_KEY_PEM || env.DESK_APP_KEY_FILE) && env.DESK_APP_CLIENT_ID && env.DESK_APP_CLIENT_SECRET);
  const { status, html } = landingPage({
    issuer,
    resource,
    unavailable: appReady ? undefined : "Hosted Desk is not set up yet: its GitHub App is missing.",
    entra: Boolean(env.DESK_ENTRA_TENANT_ID),
  });
  return new Response(html, {
    status,
    // The deployed commit, so a deploy and the outage watch can tell what is live without waking the container.
    headers: { ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8", "x-desk-version": env.DESK_VERSION ?? "unknown" },
  });
}

export default {
  async fetch(request, env) {
    const { hostname, pathname } = new URL(request.url);
    // The object throws when a deploy replaces it in the middle of a request.
    const gateway = (name) => (sent) => {
      const named = new Request(sent);
      if (env.DESK_VERSION) named.headers.set("x-desk-version", env.DESK_VERSION);
      return env.DESK_GATEWAY.get(env.DESK_GATEWAY.idFromName(name)).fetch(named).catch((error) => {
        console.log(`forward failed: ${error?.message ?? error}`);
        return notReady(pathname);
      });
    };
    if (hostname === env.CREW_HOST) {
      const member = memberAt(pathname, env);
      return member ? gateway(member.object)(new Request(new URL(`/mcp/${member.alias}`, request.url), request)) : new Response("Not found", { status: 404 });
    }
    if (request.method === "GET" && pathname === "/") {
      return frontDoorResponse(env);
    }
    // Gateway code this Worker doesn't have (another version's) is not a request for the container that is asking for it.
    if (pathname.startsWith("/code/")) return new Response("Not found", { status: 404 });
    // Hosted Desk's own check takes the same path as a person's agent, sign-in included, to a made-up desk in a container of its own.
    const forward = gateway(request.headers.has("x-desk-check") ? "check" : "primary");
    return isPerson(request) ? answerPerson(request, forward) : forward(request);
  },
};
