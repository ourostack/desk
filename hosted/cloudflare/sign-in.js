// desk.ouro.bot once its desk is answered by the Worker without containers (hosted/open): the sign-in the gateway always had, run here with the
// same keys, so every app that is connected stays connected. Nothing is kept: ids, codes and tokens all carry what they need (../src/auth).
import { httpServerHandler } from "cloudflare:node";
import { createServer } from "node:http";
import { createClientDocuments, readWithFetch } from "../src/auth/client-document.js";
import { createProvider } from "../src/auth/provider.js";
import { createRedirectPolicy } from "../src/auth/redirects.js";
import { isSet, readKeys } from "../src/identity-config.js";
import { createApp } from "../src/server.js";

const PORT = 8080;
let made;

function gateway(env, issuer) {
  if (made) return made;
  const resource = `${issuer}/mcp`;
  const { signingKeys, clientKey } = readKeys(env);
  const redirects = createRedirectPolicy(isSet(env.DESK_REDIRECTS) ? env.DESK_REDIRECTS : undefined);
  const log = (message) => console.log(`auth: ${message}`);
  const provider = createProvider({
    signingKeys,
    clientKey,
    issuer,
    resource,
    github: { clientId: env.DESK_APP_CLIENT_ID, clientSecret: env.DESK_APP_CLIENT_SECRET },
    allowedLogins: env.DESK_ALLOWED_LOGINS.split(",").map((login) => login.trim()),
    redirects,
    clientDocuments: createClientDocuments({ redirects, log, ownHost: new URL(issuer).hostname, read: readWithFetch }),
    log,
  });
  createServer(createApp({ provider, githubCallback: provider.githubCallback, issuer, resource })).listen(PORT);
  return (made = { provider, app: httpServerHandler({ port: PORT }) });
}

/** Answers a request to desk.ouro.bot. A tool call with a good sign-in goes to its person's desk; everything else is the sign-in's. */
export async function signedIn(request, env, ctx, issuer) {
  const { provider, app } = gateway(env, issuer);
  const token = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const person = token && /^\/mcp\/?$/i.test(new URL(request.url).pathname) && (await provider.verifyAccessToken(token).catch(() => null))?.extra.userId;
  if (!person) {
    // The gateway limits tries by the last address in this header. Cloudflare doesn't set it for a Worker, and a caller can make one up.
    const asked = new Request(request);
    asked.headers.set("x-forwarded-for", request.headers.get("cf-connecting-ip") ?? "unknown");
    const answer = await app.fetch(asked, env, ctx);
    const named = new Response(answer.body, answer);
    named.headers.set("x-desk-version", env.DESK_VERSION ?? "unknown");
    return named;
  }
  const sent = new Request(request);
  sent.headers.delete("authorization");
  sent.headers.set("x-desk-person", `github:${person}`);
  return env.SIGNED_IN.fetch(sent);
}
