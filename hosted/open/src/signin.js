// The pages a person sees, and signing in. Claude's side is Cloudflare's OAuth library; who the person is comes from Ouro's shared sign-in
// (Microsoft Entra), which offers Apple or an emailed code.
import { document, escapeHtml, PAGE_HEADERS } from "../../src/auth/pages.js";
import { createIdTokenVerifier } from "../../src/auth/id-token.js";
import { count, makeDesk, whoIs } from "./accounts.js";

const SCOPE = "openid profile email";
const random = () => crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
const sha256 = async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toBase64({ alphabet: "base64url", omitPadding: true });

const show = (title, body, { status = 200, headers = new Headers() } = {}) => {
  for (const [name, value] of Object.entries({ ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" })) headers.set(name, value);
  return new Response(document(title, body), { status, headers });
};
const go = (to, headers = new Headers()) => {
  headers.set("location", to);
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 303, headers });
};
const form = (action, fields, buttons) =>
  `<form method="post" action="${escapeHtml(action)}">${fields.map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join("")}<div class="ouro-button-row">${buttons}</div></form>`;
const button = (label, name = "", quiet = false) => `<button class="ouro-button${quiet ? " ouro-button-secondary" : ""}" type="submit"${name && ` name="${name}" value="1"`}>${label}</button>`;
const startAgain = (message, headers) => show("Let's start again", `<p>${message}</p><p>Go back to Claude and press <strong>Connect</strong>.</p>`, { status: 400, headers });

const front = ({ PUBLIC_URL }) =>
  show(
    "Your own desk, inside Claude",
    `<p class="ouro-lede">Ask Claude to remember something. Find it again in any chat, on any device.</p>` +
      `<p><a class="ouro-button" href="https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Desk&amp;connectorUrl=${encodeURIComponent(`${PUBLIC_URL}/mcp`)}">Add to Claude</a></p>` +
      `<p>In Claude, press <strong>Add</strong>, then <strong>Connect</strong>, and sign in with Apple or your email.</p>` +
      `<h2>Then just ask</h2><ul><li>“Remember that the spare key is with Jo.”</li><li>“Where did I leave the spare key?”</li><li>“Forget that.”</li></ul>` +
      `<h2>Private by default</h2><p>Nobody else can open your desk, and we don't read it. We run the computers it's on, so please don't keep passwords there.</p>` +
      `<h2>Good to know</h2><p>A free Claude account has room for one connector you add yourself. If yours is taken, remove it first.</p>`,
  );

async function ask(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  const wanted = await oauth.parseAuthRequest(request);
  // A stranger could register a client that sends someone's sign-in to their own site, so only Claude's own addresses are ever used.
  if (!env.CALLBACKS.split(" ").includes(wanted.redirectUri)) return show("This app can't connect", "<p>Desk works with Claude for now.</p>", { status: 400 });
  const { handle, headers } = await oauth.beginConsent(wanted);
  return show(
    "Connect your desk",
    `<p>This lets Claude save and find notes on your private desk. You'll sign in with Apple or your email, and that opens the same desk every time.</p>` +
      form("/authorize", [["handle", handle]], button("Continue") + button("Not now", "no", true)),
    { headers },
  );
}

// To Ouro's sign-in. Its "create" page also signs in people who already have an account, so everyone gets the same one.
async function toSignIn(env, wanted, headers) {
  const verifier = random();
  const nonce = random();
  const { state, headers: sent } = await env.OAUTH_PROVIDER.beginUpstream(wanted, { data: { verifier, nonce }, headers });
  const query = { client_id: env.ENTRA_CLIENT, response_type: "code", response_mode: "query", redirect_uri: `${env.PUBLIC_URL}/callback`, scope: SCOPE, prompt: "create", state, nonce, code_challenge: await sha256(verifier), code_challenge_method: "S256" };
  return go(`${env.ENTRA_URL}/oauth2/v2.0/authorize?${new URLSearchParams(query)}`, sent);
}

let verifier = null;
async function identity(env, code, { verifier: proof, nonce }) {
  const body = new URLSearchParams({ client_id: env.ENTRA_CLIENT, grant_type: "authorization_code", code, redirect_uri: `${env.PUBLIC_URL}/callback`, code_verifier: proof, scope: SCOPE });
  const response = await fetch(`${env.ENTRA_URL}/oauth2/v2.0/token`, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
  const { id_token: token } = await response.json();
  const tenantId = env.ENTRA_TENANT;
  verifier ??= createIdTokenVerifier({ issuer: `https://${tenantId}.ciamlogin.com/${tenantId}/v2.0`, clientId: env.ENTRA_CLIENT, tenantId, jwksUri: `${env.ENTRA_URL}/discovery/v2.0/keys`, fetch: (...args) => fetch(...args) });
  return verifier.verify(token, { nonce });
}

async function cameBack(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  const { request: wanted, data, headers } = await oauth.finishUpstream(request);
  const code = new URL(request.url).searchParams.get("code");
  if (!code || !data.verifier) return startAgain("Signing in stopped before it finished, so nothing was connected.", headers);
  const person = await identity(env, code, data).catch(() => null);
  if (!person) {
    await count(env, false, "error_sign_in");
    return startAgain("We couldn't confirm that sign-in.", headers);
  }
  const known = await whoIs(env, person);
  if (known.closed) return show("This desk is closed", "<p>It can't be opened any more. Nothing was connected.</p>", { status: 403, headers });
  if (known.account) return connect(env, wanted, known, headers);
  const { taken, newcomer } = known;
  await count(env, newcomer?.ours, "signed_in_new");
  const next = await oauth.beginUpstream(wanted, { data: { newcomer }, headers });
  const action = `/start?state=${encodeURIComponent(next.state)}`;
  if (taken) {
    return show("You already have a desk", `<p>It opens with the other way you signed in: Apple if you used your email just now, or your email if you used Apple.</p>${form(action, [], button("Sign in the other way", "other"))}`, { headers: next.headers });
  }
  return show(
    "Make your desk",
    `<p>This makes a new, empty desk that only you can open.</p>` +
      `<p>Claude will then ask what Desk may do. Choose <strong>Always allow</strong> for finding notes. Then ask it to remember something.</p>` +
      form(action, [], button("Make my desk") + button("I already have one", "other", true)),
    { headers: next.headers },
  );
}

async function start(request, env) {
  const { request: wanted, data, headers } = await env.OAUTH_PROVIDER.finishUpstream(request);
  if ((await request.formData()).has("other")) return toSignIn(env, wanted, headers);
  if (!data.newcomer) return startAgain("That page is out of date.", headers);
  const made = await makeDesk(env, data.newcomer, request);
  const { refused } = made;
  if (refused === "closed") return show("Desk isn't open yet", "<p>We're still trying it out, so new desks aren't available. Nothing was connected.</p>", { status: 403, headers });
  if (refused) return show("Too many new desks today", "<p>A lot of desks were made from your network today. Try again tomorrow, or from another connection. Nothing was connected.</p>", { status: 429, headers });
  return connect(env, wanted, made, headers);
}

async function connect(env, wanted, { account, ours }, headers) {
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({ request: wanted, userId: account, metadata: {}, scope: wanted.scope, props: { account, since: Date.now() } });
  await count(env, ours, "connected");
  return go(redirectTo, headers);
}

async function answer(request, env) {
  const { pathname } = new URL(request.url);
  switch (`${request.method} ${pathname}`) {
    case "GET /":
      await count(env, false, "page_opened");
      return front(env);
    case "GET /authorize":
      return ask(request, env);
    case "POST /authorize": {
      const fields = await request.clone().formData();
      const handle = String(fields.get("handle"));
      if (fields.has("no")) {
        const { redirectTo, headers } = await env.OAUTH_PROVIDER.denyConsent(request, handle);
        return go(redirectTo, headers);
      }
      const { request: wanted, headers } = await env.OAUTH_PROVIDER.approveConsent(request, handle);
      await count(env, false, "sign_in_started");
      return toSignIn(env, wanted, headers);
    }
    case "GET /callback":
      return cameBack(request, env);
    case "POST /start":
      return start(request, env);
    default:
      return show("Nothing here", `<p><a href="/">Go to the front page</a></p>`, { status: 404 });
  }
}

export const pages = {
  async fetch(request, env) {
    try {
      return await answer(request, env);
    } catch (error) {
      // The library's refusals: a link that expired, was used already, or came from another browser.
      if (error?.name === "AuthorizationError") return startAgain("That link has expired, was already used, or was opened in another browser.");
      console.error(error);
      await count(env, false, "error_page");
      return show("That didn't work", "<p>Something went wrong on our side, and nothing was connected. Try again in a minute.</p>", { status: 503 });
    }
  },
};
