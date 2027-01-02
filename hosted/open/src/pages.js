// Which page answers which address.
import { account, failed } from "./account.js";
import { count } from "./accounts.js";
import { inUse } from "./in-use.js";
import { ACCOUNT, go, show, startAgain } from "./html.js";
import { fromGithub, GITHUB } from "./move.js";
import { knowsCheck, newcomer } from "./newcomers.js";
import { people } from "./people.js";
import { privacy, terms } from "./policies.js";
import { ask, cameBack, front, start, toSignIn } from "./signin.js";

async function answer(request, env) {
  const { pathname } = new URL(request.url);
  switch (`${request.method} ${pathname}`) {
    case "GET /":
      await count(env, false, "page_opened");
      return front(env);
    case "GET /privacy":
      return privacy();
    case "GET /terms":
      return terms();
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
      await inUse(env, request);
      await count(env, false, "sign_in_started");
      return toSignIn(env, wanted, headers);
    }
    case "GET /callback":
      return cameBack(request, env);
    case `GET ${GITHUB}`:
      return fromGithub(request, env);
    case "GET /newcomer":
      return knowsCheck(request, env);
    case "POST /newcomer":
      return newcomer(request, env);
    case "POST /start":
      return start(request, env);
    default:
      if (pathname === ACCOUNT || pathname === `${ACCOUNT}/desk.zip`) return account(request, env);
      if (/^\/(spaces|join)\//.test(pathname)) return people(request, env);
      return show("Nothing here", `<p><a class="ouro-button" href="/">Go to the front page</a></p>`, { status: 404 });
  }
}

/** Every page. */
export const pages = {
  async fetch(request, env) {
    try {
      return await answer(request, env);
    } catch (error) {
      // The library's refusals: a link that expired, was used already, or came from another browser.
      if (error?.name === "AuthorizationError") return startAgain("That link has expired, was already used, or was opened in another browser. If you pressed a button twice, start again and press it once.");
      console.error(error);
      await count(env, false, "error_page");
      if (new URL(request.url).pathname.startsWith(ACCOUNT)) return failed();
      return show("That didn't work", "<p>Something went wrong on our side, and nothing was connected. Try again in a minute.</p>", { status: 503 });
    }
  },
};
