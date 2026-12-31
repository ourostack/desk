// my.ouro.bot: a private desk for anyone, inside the AI app they already have.
import { env as settings, WorkerEntrypoint } from "cloudflare:workers";
import { getOAuthApi, OAuthError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { forgetOld, openAccount } from "./accounts.js";
import { catchUp } from "./catch-up.js";
import { keepingTrack } from "./in-use.js";
import { byLink, keyIn } from "./links.js";
import { tellSlugger } from "./news.js";
import { pages } from "./pages.js";
import { NOT_YET, redirects } from "./signin.js";
import { eraseClosed, eraseEmpty } from "./spaces.js";
import { api } from "./tools.js";

export { Desk } from "./desk.js";

const DAY = 86_400;

const signIn = {
  apiRoute: "/mcp",
  apiHandler: api,
  defaultHandler: pages,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  clientIdMetadataDocumentEnabled: true,
  resourceMetadata: { resource: `${settings.PUBLIC_URL}/mcp`, resource_name: "Desk" },
  scopesSupported: ["desk"],
  accessTokenTTL: 3600,
  // A sign-in lasts while it is used, and lapses after 180 quiet days. The app it belongs to has to outlast it.
  refreshTokenTTL: 180 * DAY,
  refreshTokenIdleTTL: 180 * DAY,
  clientRegistrationTTL: 720 * DAY,
  clientRegistrationCallback({ clientMetadata }) {
    if (!clientMetadata.redirect_uris?.every(redirects.allows)) return { code: "invalid_redirect_uri", description: NOT_YET, status: 400 };
  },
  async tokenExchangeCallback({ grantType, props, env }) {
    if (grantType === "refresh_token" && !(await openAccount(env, props))) throw new OAuthError("invalid_grant", { description: "This desk was signed out" });
  },
};
const provider = new OAuthProvider(signIn);

/** The entrance for desk.ouro.bot, which signs its own people in (../cloudflare/sign-in.js) and says who is asking. Only a Worker of ours can be bound to it, so it takes its word. */
export class SignedIn extends WorkerEntrypoint {
  fetch(request) {
    return byLink(request, this.env, this.ctx, request.headers.get("x-desk-person"));
  }
}

export default {
  fetch(request, env, ctx) {
    const key = keyIn(new URL(request.url).pathname);
    return key ? byLink(request, env, ctx, key) : provider.fetch(request, env, ctx);
  },
  async scheduled(_event, env) {
    // One that fails is tried again in five minutes, and doesn't stop the others.
    const done = await Promise.allSettled([tellSlugger(env), forgetOld(env), eraseClosed(env, getOAuthApi(signIn, env)), eraseEmpty(env), catchUp(env), keepingTrack(env)]);
    for (const { reason } of done) if (reason) console.error(reason);
  },
};
