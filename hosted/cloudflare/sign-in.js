// desk.ouro.bot once its desk is answered by the Worker without containers (hosted/open): the sign-in the gateway always had, run here with the
// same keys, so every app that is connected stays connected. Nothing is kept: ids, codes and tokens all carry what they need (../src/auth).
import { httpServerHandler } from "cloudflare:node";
import { createServer } from "node:http";
import { createProvider } from "../src/auth/provider.js";
import { createRedirectPolicy } from "../src/auth/redirects.js";
import { createApp } from "../src/server.js";

const PORT = 8080;
let made;

function gateway(env, issuer) {
  if (made) return made;
  const resource = `${issuer}/mcp`;
  const provider = createProvider({
    signingKeys: [{ key: env.DESK_SIGNING_KEY }],
    clientKey: env.DESK_CLIENT_KEY || env.DESK_SIGNING_KEY,
    issuer,
    resource,
    github: { clientId: env.DESK_APP_CLIENT_ID, clientSecret: env.DESK_APP_CLIENT_SECRET },
    allowedLogins: env.DESK_ALLOWED_LOGINS.split(",").map((login) => login.trim()),
    redirects: createRedirectPolicy(env.DESK_REDIRECTS || undefined),
    log: (message) => console.log(`auth: ${message}`),
  });
  createServer(createApp({ provider, githubCallback: provider.githubCallback, issuer, resource })).listen(PORT);
  return (made = { provider, app: httpServerHandler({ port: PORT }) });
}

/** Answers a request to desk.ouro.bot. A tool call with a good sign-in goes to its person's desk; everything else is the sign-in's. */
export async function signedIn(request, env, ctx, issuer) {
  const { provider, app } = gateway(env, issuer);
  const token = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const person = token && new URL(request.url).pathname === "/mcp" && (await provider.verifyAccessToken(token).catch(() => null))?.extra.userId;
  if (!person) return app.fetch(request, env, ctx);
  const sent = new Request(request);
  sent.headers.delete("authorization");
  sent.headers.set("x-desk-person", `github:${person}`);
  return env.SIGNED_IN.fetch(sent);
}
