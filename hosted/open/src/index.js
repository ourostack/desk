// my.ouro.bot: a private desk for anyone, inside the Claude they already have.
import { env as settings } from "cloudflare:workers";
import { OAuthError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { forgetOldLimits, openAccount } from "./accounts.js";
import { tellSlugger } from "./news.js";
import { pages } from "./signin.js";
import { api } from "./tools.js";

export { Desk } from "./desk.js";

const DAY = 86_400;

const provider = new OAuthProvider({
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
  // A sign-in lasts while it is used, and lapses after 180 quiet days.
  refreshTokenIdleTTL: 180 * DAY,
  async tokenExchangeCallback({ grantType, props, env }) {
    if (grantType === "refresh_token" && !(await openAccount(env, props))) throw new OAuthError("invalid_grant", { description: "This desk was signed out" });
  },
});

export default {
  fetch: (request, env, ctx) => provider.fetch(request, env, ctx),
  async scheduled(_event, env) {
    await tellSlugger(env);
    await forgetOldLimits(env);
    await provider.purgeExpiredData(env);
  },
};
