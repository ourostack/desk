// Signing in. The app's side is Cloudflare's OAuth library; who the person is comes from Ouro's shared sign-in (Microsoft Entra), which offers
// Apple or an emailed code. Our own pages use the same sign-in, and then remember the person for an hour.
import { env as settings } from "cloudflare:workers";
import { createIdTokenVerifier } from "../../src/auth/id-token.js";
import { createRedirectPolicy } from "../../src/auth/redirects.js";
import { failed, signedInFor } from "./account.js";
import { code, count, finishedSignIn, fullToday, makeDesk, newPerson, openAccount, sentToSignIn, whoIs } from "./accounts.js";
import { use } from "./move.js";
import { ACCOUNT, addToClaude, ALWAYS_ALLOW, back as goBack, button, form, go, named, ONE_CONNECTOR, show, startAgain } from "./html.js";

const SCOPE = "openid profile email";
const random = () => crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
const sha256 = async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toBase64({ alphabet: "base64url", omitPadding: true });

/** Where a sign-in may be sent. A stranger could register an app that sends someone's to their own site, so it goes only to apps we know and to the person's own computer. */
export const redirects = createRedirectPolicy(settings.CALLBACKS);
export const NOT_YET = "Desk works with Claude, ChatGPT, VS Code and apps on your own computer for now";
const APPS = { "claude.ai": "Claude", "claude.com": "Claude", "chatgpt.com": "ChatGPT", "vscode.dev": "VS Code", "insiders.vscode.dev": "VS Code" };
/** What to call the app that asked, from where its answer goes, because an app can give itself any name. Nothing for one on the person's own computer. */
const appOf = ({ redirectUri }) => {
  const { protocol, hostname } = new URL(redirectUri);
  return protocol === "http:" ? undefined : APPS[hostname] ?? hostname;
};

export const front = (env) =>
  show(
    "Your own desk, inside Claude",
    `<p class="ouro-lede">Ask Claude to remember something. Find it again in any chat, on any device.</p>` +
      addToClaude(env) +
      `<h2>Then just ask</h2><ul><li>“Remember that the spare key is with Jo.”</li><li>“Where did I leave the spare key?”</li><li>“Forget that.”</li></ul>` +
      `<h2>Private by default</h2><p>Nobody else can open your desk, and we don't read it. We run the computers it's on, so please don't keep passwords there.</p><p>You can download it, move it to your own GitHub, sign out everywhere or delete it whenever you like, on <a href="${ACCOUNT}">your account page</a>.</p>` +
      `<h2>Good to know</h2><p>${ONE_CONNECTOR}</p>`,
  );

export async function ask(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  const wanted = await oauth.parseAuthRequest(request);
  if (!redirects.allows(wanted.redirectUri)) return show("This app can't connect", `<p>${NOT_YET}.</p>`, { status: 400 });
  const { handle, headers } = await oauth.beginConsent(wanted);
  return show(
    "Connect your desk",
    `<p>This lets ${appOf(wanted) ?? "an app on this computer"} save and find notes on your private desk. You'll sign in with Apple or your email, and that opens the same desk every time. If you've signed in to Desk before, sign in the same way again.</p>` +
      form("/authorize", [["handle", handle]], button("Continue") + button("Not now", "no", true)),
    { headers },
  );
}

/** Whether Ouro's sign-in is up, as far as we can tell from here. Only signing in needs it: an app's own access is renewed without it. */
const answers = (env) => fetch(`${env.ENTRA_URL}/discovery/v2.0/keys`, { signal: AbortSignal.timeout(5000) }).then(({ status }) => status < 500, () => false);
async function notWorking(env, headers, back) {
  await count(env, false, "error_sign_in_down");
  return show("Signing in isn't working right now", `<p>This is a fault on our side, and nothing changed. If an app already has your desk, it still works there.</p><p>${back ? "Try again later, from the same page." : "Later, go back to the app you came from and connect again."}</p>`, { status: 503, headers });
}

/** Whether a browser says it's opening this page for someone, by its address or a button on it. A scanner trying addresses doesn't say so. */
export const byPerson = (request) => request.headers.get("sec-fetch-dest") === "document";

// To Ouro's sign-in, for an app's request `wanted` or for our own page at `back`. Its "create" page also signs in people who already have an account, so everyone gets the same one, except someone who has just said they have a desk (`prompt` "login"). `change` is what the sign-in is for when it is about a desk they are signed in to already (account.js). `person` is false when it may be a program that asked.
// Microsoft bills for each new person before we know who they are, so once a day's worth have signed in, everyone goes to an app of ours that takes only people who already have an Ouro sign-in, and newcomers are told first.
export async function toSignIn(env, wanted, headers, back, { change, prompt = "create", again, person = true } = {}) {
  if (!(await answers(env))) return notWorking(env, headers, back);
  const full = await fullToday(env, "new_person");
  if (full && change?.step === "new") return show("Try again tomorrow", `<p>Desk has reached today's limit for new sign-ins, so you can't add one now. Nothing changed, and the way you sign in today still works.</p>${goBack}`, { status: 429, headers });
  if (full && prompt === "create") return comeBackTomorrow(env, wanted, headers, back);
  if (person) await sentToSignIn(env);
  const client = full ? env.ENTRA_CLIENT_KNOWN : env.ENTRA_CLIENT;
  const verifier = random();
  const nonce = random();
  const { state, headers: sent } = await env.OAUTH_PROVIDER.beginUpstream(wanted, { data: { verifier, nonce, client, back, change, again, sent: Date.now() }, headers });
  const query = { client_id: client, response_type: "code", response_mode: "query", redirect_uri: `${env.PUBLIC_URL}/callback`, scope: SCOPE, prompt, state, nonce, code_challenge: await sha256(verifier), code_challenge_method: "S256" };
  return go(`${env.ENTRA_URL}/oauth2/v2.0/authorize?${new URLSearchParams(query)}`, sent);
}

async function comeBackTomorrow(env, wanted, headers, back) {
  const next = await env.OAUTH_PROVIDER.beginUpstream(wanted, { data: { back, at: Date.now() }, headers });
  return show(
    "Come back tomorrow for a new desk",
    `<p>Only so many people can start in a day, and today's places are taken. Nothing was connected.</p><p>If you already have a desk, you can still sign in.</p>${form(`/start?state=${encodeURIComponent(next.state)}`, [], button("I already have a desk", "other") + (wanted ? button("Not now", "no", true) : ""))}`,
    { status: 429, headers: next.headers },
  );
}

const verifiers = new Map();
async function identity(env, code, { verifier: proof, nonce, client = env.ENTRA_CLIENT }) {
  const body = new URLSearchParams({ client_id: client, grant_type: "authorization_code", code, redirect_uri: `${env.PUBLIC_URL}/callback`, code_verifier: proof, scope: SCOPE });
  const response = await fetch(`${env.ENTRA_URL}/oauth2/v2.0/token`, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
  const { id_token: token } = await response.json();
  const tenantId = env.ENTRA_TENANT;
  if (!verifiers.has(client)) verifiers.set(client, createIdTokenVerifier({ issuer: `https://${tenantId}.ciamlogin.com/${tenantId}/v2.0`, clientId: client, tenantId, jwksUri: `${env.ENTRA_URL}/discovery/v2.0/keys`, fetch: (...args) => fetch(...args) }));
  const person = await verifiers.get(client).verify(token, { nonce });
  // When they last really signed in: coming back from Microsoft doesn't show that, because it lets a browser it remembers straight through.
  const { auth_time: signedIn } = JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(token.split(".")[1], { alphabet: "base64url" })));
  return { ...person, signedIn: signedIn * 1000 };
}

export async function cameBack(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  const { request: wanted, data, headers } = await oauth.finishUpstream(request);
  const code = new URL(request.url).searchParams.get("code");
  if (!code || !data.verifier) return startAgain("Signing in stopped before it finished, so nothing changed.", headers, data.back);
  const person = await identity(env, code, data).catch(() => null);
  if (!person) {
    if (!(await answers(env))) return notWorking(env, headers, data.back);
    await count(env, false, "error_sign_in");
    return startAgain("We couldn't confirm that sign-in.", headers, data.back);
  }
  // Microsoft lets a browser it remembers straight through, and on a shared computer that can be someone else. So only signing in just now counts, and anyone it let through is asked again. The clocks may differ by a few seconds. Two minutes is the most, so that a sign-in someone gave up on can't be finished later with another person's.
  const { back, change } = data;
  if (!(person.signedIn > Math.max(data.sent - 5000, Date.now() - 120_000))) {
    if (data.again) {
      await count(env, false, "error_sign_in_old");
      return startAgain("We couldn't confirm that sign-in.", headers, back);
    }
    return toSignIn(env, wanted, headers, back, { change, prompt: "login", again: true });
  }
  await finishedSignIn(env);
  const known = await whoIs(env, person);
  if (!known.account) await newPerson(env, known.newcomer?.ours, person);
  if (change) {
    return signedInFor(request, env, person, change, headers).catch(async (error) => {
      console.error(error);
      await count(env, false, "error_page");
      return failed(headers);
    });
  }
  // Asked now, because someone else can have connected an app of theirs and left Ouro's sign-in waiting on this screen.
  const app = wanted && appOf(wanted);
  const yours = `If you didn't just ${app ? `press Connect in your own ${app}` : "connect an app on this computer"}, choose Not now.`;
  const notNow = button("Not now", "no", true);
  await count(env, known.ours ?? known.newcomer?.ours, "signed_in");
  if (known.closed) return show("This desk is closed", "<p>It was deleted, and is being erased. Within the hour you can start a new one the same way.</p>", { status: 403, headers });
  if (known.account) {
    if (back) return finish(env, null, back, known, headers);
    const { state, headers: sent } = await oauth.beginUpstream(wanted, { data: { known, at: Date.now() }, headers });
    return show(`Connect this desk to ${app ?? "an app on this computer"}?`, `<p>It's the desk that ${named(person, "your Apple sign-in")} opens. The ${app ?? "app"} that sent you here can then find, add and change everything on it. ${yours}</p>${form(`/start?state=${encodeURIComponent(state)}`, [], button("Connect") + notNow)}`, { headers: sent });
  }
  const { taken, newcomer } = known;
  await count(env, newcomer?.ours, "signed_in_new");
  const next = await oauth.beginUpstream(wanted, { data: { newcomer, back, at: Date.now() }, headers });
  const action = `/start?state=${encodeURIComponent(next.state)}`;
  if (taken) {
    return show("You already have a desk", `<p>It opens with the other way you signed in: Apple if you used your email just now, or your email if you used Apple.</p>${form(action, [], button("Sign in the other way", "other"))}`, { headers: next.headers });
  }
  // Whoever wants their account page most likely has a desk already.
  if (back === ACCOUNT) {
    return show("This opens no desk yet", `<p>If you have a desk, sign in the way you did when you made it. If you don't, you can make one now: new, empty, and only you can open it.</p>${form(action, [], button("Sign in another way", "other") + button("Make my desk", "", true))}`, { headers: next.headers });
  }
  return show(
    back ? "First, a desk of your own" : "Make your desk",
    `<p>This makes a new, empty desk for ${named(person, "your Apple sign-in")}${back ? ". Nobody else can open it. Then you'll go on to what's being shared with you." : ` and connects it to the ${app ?? "app"} that sent you here. Nobody else can open it. ${yours}`}</p>` +
      (back ? "" : `<p>${app === "Claude" ? `${ALWAYS_ALLOW} Then ask it` : "Then ask it"} to remember something.</p>`) +
      form(action, [], button("Make my desk") + button("I already have one", "other", true) + (back ? "" : notNow)),
    { headers: next.headers },
  );
}

export async function start(request, env) {
  const { request: wanted, data, headers } = await env.OAUTH_PROVIDER.finishUpstream(request);
  if (data.change) return toSignIn(env, null, headers, ACCOUNT, { change: data.change, prompt: "login" });
  const pressed = await request.formData();
  if (data.repositories) return use(env, data, pressed.get("repository"), headers);
  if (pressed.has("no")) return show("Nothing was connected", "<p>You can close this page.</p>", { headers });
  const inTime = Date.now() - data.at < 5 * 60_000;
  if (data.known) {
    // Signing out everywhere, or deleting the desk, takes this question back too.
    const still = inTime && (await openAccount(env, { account: data.known.account, since: data.at }));
    return still ? finish(env, wanted, null, data.known, headers) : startAgain("That took a while, or the desk was signed out, so nothing was connected.", headers);
  }
  if (pressed.has("other")) return toSignIn(env, wanted, headers, data.back, { prompt: "login" });
  if (!data.newcomer || !inTime) return startAgain("That page is out of date, so nothing was made.", headers, data.back);
  const made = await makeDesk(env, data.newcomer, request);
  const { refused } = made;
  if (refused === "closed") return show("Desk isn't open yet", "<p>We're still trying it out, so new desks aren't available. Nothing was connected.</p>", { status: 403, headers });
  if (refused === "full") return show("Come back tomorrow for a new desk", "<p>Only so many desks can be made in a day, and today's are taken. Nothing was connected.</p>", { status: 429, headers });
  if (refused) return show("Too many new desks today", "<p>A lot of desks were made from your network today. Try again tomorrow, or from another connection. Nothing was connected.</p>", { status: 429, headers });
  return finish(env, wanted, data.back, made, headers);
}

async function finish(env, wanted, back, { account, ours }, headers) {
  if (back) return go(back, await remember(env, account, headers));
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({ request: wanted, userId: account, metadata: {}, scope: wanted.scope, props: { account, since: Date.now() } });
  await count(env, ours, "connected");
  return go(redirectTo, headers);
}

// Who is looking at our own pages, for an hour: `account.since.code`, where the code is made with KEY.
const COOKIE = "__Host-desk-person";
const HOUR = 3600;
export const FORGET = `${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
async function remember(env, account, headers) {
  const said = `${account}.${Date.now()}`;
  headers.append("set-cookie", `${COOKIE}=${said}.${await code(env, `page ${said}`)}; Path=/; Max-Age=${HOUR}; Secure; HttpOnly; SameSite=Lax`);
  return headers;
}

/** The account of whoever signed in to our pages in this browser in the last hour, or the last `seconds`, or null. */
export async function whoIsHere(request, env, seconds = HOUR) {
  const [, account, since, proof] = new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)\\.(\\d+)\\.(\\w+)`).exec(request.headers.get("cookie") ?? "") ?? [];
  if (!account || Date.now() - since > seconds * 1000 || proof !== (await code(env, `page ${account}.${since}`))) return null;
  return openAccount(env, { account, since: Number(since) });
}
