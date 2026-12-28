// Cloudflare Worker + Durable Object Container router for Hosted Desk (`ouro-desk-hosted`).
// Runs the gateway on scale-to-zero Cloudflare Containers (bills active seconds only), with the code this Worker was deployed with, and
// serves the read-only public front door (`GET /`) and the pages' assets (wrangler.jsonc) at the edge without waking the container.
import { DurableObject } from "cloudflare:workers";
import { landingPage, PAGE_HEADERS } from "../src/auth/pages.js";
import { crewNames, hasMoved, memberAt, settingsFor } from "./crews.js";
import { answerPerson, createGateway, isPerson, notReady, signInFirst } from "./gateway.js";
import { signedIn } from "./sign-in.js";

// The desks only Hosted Desk's own check uses (infra/save-check.mjs): its own, and the Crew called "check" in CREWS.
const MADE_UP = ["check", "crew:check"];

export class DeskGatewayContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const room = MADE_UP.includes(ctx.id.name)
      ? { givesWay: true }
      : { makeRoom: () => Promise.all(MADE_UP.map((name) => env.DESK_GATEWAY.get(env.DESK_GATEWAY.idFromName(name)).giveWay())) };
    this.gateway = createGateway({ container: ctx.container, storage: ctx.storage, env: settingsFor(ctx.id.name, env), ...room });
    if (ctx.container.running) this.gateway.keep();
  }

  fetch(request) {
    return this.gateway.fetch(request);
  }

  alarm() {
    return this.gateway.alarm();
  }

  giveWay() {
    return this.gateway.giveWay();
  }

  awake() {
    return this.ctx.container.running;
  }
}

// Whether a desk people use is awake.
const inUse = async (env) => {
  const names = ["primary", ...crewNames(env)].filter((name) => !MADE_UP.includes(name));
  return (await Promise.all(names.map((name) => env.DESK_GATEWAY.get(env.DESK_GATEWAY.idFromName(name)).awake()))).includes(true);
};

// Lets a chat app that connects from its own web page use a private link (CORS). The key in the link is all that opens it, so any page may
// ask. "*" leaves out Authorization, and pages can't read a session id they aren't shown.
const ANY_PAGE = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE",
  "access-control-allow-headers": "*, Authorization",
  "access-control-expose-headers": "*",
  "access-control-max-age": "7200",
};
const forAnyPage = (answer) => {
  const open = new Response(answer.body, answer);
  for (const [name, value] of Object.entries(ANY_PAGE)) open.headers.set(name, value);
  return open;
};

const issuerOf = (env) => (env.DESK_PUBLIC_URL || "https://desk.ouro.bot").replace(/\/+$/, "");

export function frontDoorResponse(env) {
  const issuer = issuerOf(env);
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
  async fetch(request, env, ctx) {
    const { hostname, pathname } = new URL(request.url);
    // The object throws when a deploy replaces it in the middle of a request.
    const gateway = (name) => (sent) => env.DESK_GATEWAY.get(env.DESK_GATEWAY.idFromName(name)).fetch(sent).catch((error) => {
      console.log(`forward failed: ${error?.message ?? error}`);
      return notReady(pathname);
    });
    // The hourly check starts only while everyone's desk is asleep. There are two places, and a desk that opens while the check has the last one
    // waits some 17 seconds for it, longer than Claude does.
    if (request.headers.has("x-desk-check-if-quiet") && (await inUse(env))) return notReady(pathname, "busy");
    if (hostname === env.CREW_HOST) {
      if (request.method === "OPTIONS") return forAnyPage(new Response(null, { status: 204 }));
      const member = memberAt(pathname, env);
      // Passed on as it came: the key in it is what opens the desk there.
      if (member?.moved) return forAnyPage(await env.OPEN.fetch(request));
      return forAnyPage(member ? await gateway(member.object)(new Request(new URL(`/mcp/${member.alias}`, request.url), request)) : new Response("Not found", { status: 404, headers: { "x-desk-version": env.DESK_VERSION ?? "unknown" } }));
    }
    if (request.method === "GET" && pathname === "/") {
      return frontDoorResponse(env);
    }
    const checking = request.headers.has("x-desk-check");
    const unsigned = !checking && pathname === "/mcp" && signInFirst(request, `${issuerOf(env)}/mcp`);
    if (unsigned) return unsigned;
    if (!checking && hasMoved(env, "desk")) return signedIn(request, env, ctx, issuerOf(env));
    // Hosted Desk's own check takes the same path as a person's agent, sign-in included, to a made-up desk in a container of its own.
    const forward = gateway(checking ? "check" : "primary");
    return isPerson(request) ? answerPerson(request, forward) : forward(request);
  },
};
