// Microsoft asks here before it makes an Ouro sign-in for someone new to Desk, because it bills for each one. So a day's limit stops them before they cost anything, and never meets anyone who has a sign-in.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { admit, finishedSignIn, placesOpen } from "./accounts.js";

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

export async function newcomer(request, env) {
  if (!(await fromMicrosoft(request, env))) return new Response(null, { status: 401 });
  const { data } = await request.json();
  const { identities = [] } = data.userSignUpInfo ?? {};
  if (await admit(env, identities.map(({ issuer, issuerAssignedId }) => `${issuer} ${issuerAssignedId}`).sort().join(" "))) return say({ "@odata.type": "microsoft.graph.attributeCollectionStart.continueWithDefaultBehavior" });
  // Being turned away here shows that signing in works.
  await finishedSignIn(env);
  return say({
    "@odata.type": "microsoft.graph.attributeCollectionStart.showBlockPage",
    title: "Desk is full for today",
    message: `New places open ${placesOpen()}, so please come back then. If you already have a desk, go back and sign in the way you did when you made it.`,
  });
}
