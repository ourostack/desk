// Microsoft asks here before it makes an Ouro sign-in for someone new to Desk, because it bills for each one. So a day's limit stops them before they cost anything, and never meets anyone who has a sign-in.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { admit, code, finishedSignIn, placesOpen } from "./accounts.js";

// The app Microsoft calls from, the same in every tenant.
const MICROSOFT = "99045fe1-7639-4a75-9d4a-577b6ca3810f";
let keys;

async function fromMicrosoft(request, env) {
  const [, token] = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "") ?? [];
  if (!token) return false;
  keys ??= createRemoteJWKSet(new URL(`${env.ENTRA_URL}/discovery/v2.0/keys`));
  const tenant = env.ENTRA_TENANT;
  try {
    const { payload } = await jwtVerify(token, keys, { algorithms: ["RS256"], issuer: `https://${tenant}.ciamlogin.com/${tenant}/v2.0`, audience: env.ENTRA_NEWCOMERS, requiredClaims: ["exp"] });
    return payload.azp === MICROSOFT && payload.tid === tenant;
  } catch (error) {
    console.error(error.code);
    return false;
  }
}

const say = (action) => Response.json({ data: { "@odata.type": "microsoft.graph.onAttributeCollectionStartResponseData", actions: [action] } });

const refuse = (title, message) => say({ "@odata.type": "microsoft.graph.attributeCollectionStart.showBlockPage", title, message });
const BROKEN = "Desk can't take new people right now";
const DESK = "If you already have a desk, sign in the way you did when you made it.";

// Our own check signs up as a newcomer whose address only we know (../sign-up-check.mjs). It is never counted and never let through.
const mine = (env) => (env.CHECK_ADDRESS ?? "").trim().toLowerCase();
const isCheck = (env, address) => Boolean(mine(env)) && String(address ?? "").toLowerCase() === mine(env);

/** Tells the check, before it starts, that this version would know its address. Only someone with CHECK_KEY can ask, so nobody can try addresses here. */
export async function knowsCheck(request, env) {
  const known = mine(env) && env.CHECK_KEY && (await code({ KEY: env.CHECK_KEY.trim() }, mine(env))) === new URL(request.url).searchParams.get("check");
  return new Response(null, { status: known ? 204 : 404 });
}

export async function newcomer(request, env) {
  // The app's id, public anyway, lets newcomers.mjs check that the deployed one is right.
  if (!(await fromMicrosoft(request, env))) return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer resource="${env.ENTRA_NEWCOMERS}"` } });
  const { data } = await request.json();
  const identities = data.userSignUpInfo?.identities ?? [];
  if (identities.some(({ issuerAssignedId }) => isCheck(env, issuerAssignedId))) {
    const [who, ip] = [crypto.randomUUID(), crypto.randomUUID()];
    const may = await admit(env, who, ip, true).catch((error) => console.error(error));
    if (!may) return refuse(BROKEN, "Desk's sign-up check found this.");
    const met = env.SIGN_UPS !== "open" ? "met closed sign-ups" : may === "yes" ? "got through" : "met a full day";
    return refuse(`Desk's sign-up check ${met}`, "This page is only for Desk's own check. Nothing was made or counted.");
  }
  const who = identities.map(({ issuer, issuerAssignedId }) => `${issuer} ${issuerAssignedId}`).sort().join(" ");
  // Someone Microsoft doesn't name counts each time, so the limit still holds.
  const may = await admit(env, who || crypto.randomUUID(), data.authenticationContext?.client?.ip ?? "unknown").catch((error) => console.error(error));
  // Without an answer from us, Microsoft shows only an error code and no way back.
  if (!may) return refuse(BROKEN, `Something went wrong on our side. Try again in a few minutes, from the app or link you used. ${DESK}`);
  if (may === "yes") return say({ "@odata.type": "microsoft.graph.attributeCollectionStart.continueWithDefaultBehavior" });
  // Being turned away here shows that signing in works.
  await finishedSignIn(env);
  if (may === "busy") return refuse("Too many sign-ups from your connection today", `Places open again ${placesOpen()}. Try again then, or use another connection, such as your phone's. ${DESK}`);
  return refuse("Desk is full for today", `Desk takes a limited number of new people each day. Places open again ${placesOpen()}. Come back then from the app or link you used. ${DESK}`);
}
