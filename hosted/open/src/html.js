// The pieces every page is made of, on Ouro UI's plain page (hosted/src/auth/pages.js).
import { document, escapeHtml, PAGE_HEADERS } from "../../src/auth/pages.js";

export { escapeHtml };

// In a new tab, because going back to a page in the middle of signing in starts that again.
const policy = (at, label) => `<a href="${at}" target="_blank" rel="noopener">${label}</a>`;
const FOOT = `<footer class="ouro-site-foot"><nav class="ouro-page" aria-label="Policies">${policy("/privacy", "Privacy")}${policy("/terms", "Terms")}</nav></footer>`;
/** What someone reads beside the button that makes their desk. */
export const AGREE = `<p>By making a desk, you agree to ${policy("/terms", "the terms")}.</p>`;

// An invitation's address never goes to another site as a referrer. "no-referrer" does that too, but then browsers don't say which site a button
// was pressed on either, and people.js needs that.
export const show = (title, body, { status = 200, headers = new Headers() } = {}) => {
  for (const [name, value] of Object.entries({ ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8", "referrer-policy": "same-origin" })) headers.set(name, value);
  return new Response(document(title, body, FOOT), { status, headers });
};
export const go = (to, headers = new Headers()) => {
  headers.set("location", to);
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 303, headers });
};
export const form = (action, fields, buttons, inside = "") =>
  `<form method="post" action="${escapeHtml(action)}">${fields.map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join("")}${inside}<div class="ouro-button-row">${buttons}</div></form>`;
export const button = (label, name = "", quiet = false, value = "1") => `<button class="ouro-button${quiet ? " ouro-button-secondary" : ""}" type="submit"${name && ` name="${name}" value="${escapeHtml(value)}"`}>${escapeHtml(label)}</button>`;
/** The page where someone looks after their desk (account.js), and the button that goes back there. */
export const ACCOUNT = "/account";
export const back = `<a class="ouro-button ouro-button-secondary" href="${ACCOUNT}">Go back</a>`;
/** The address of an Ouro sign-in, or `otherwise` when it has none. */
export const named = ({ email }, otherwise) => (email ? `<strong>${escapeHtml(email)}</strong>${/@privaterelay\.appleid\.com$/i.test(email) ? " (the private address Apple made for you)" : ""}` : otherwise);
/** `back` is the page of ours they were on their way to, if we know it. */
export const startAgain = (message, headers, back) => show("Let's start again", `<p>${message}</p>${back ? `<p><a class="ouro-button" href="${escapeHtml(back)}">Try again</a></p>` : "<p>Go back to the app you came from and connect again, or open your link again. If you were on <a href=\"/account\">your account page</a>, start from there.</p>"}`, { status: 400, headers });

/** The button that opens Claude's own form for adding Desk. */
export const addToClaude = ({ PUBLIC_URL }, here) => `<p><a class="ouro-button" href="https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Desk&amp;connectorUrl=${encodeURIComponent(`${PUBLIC_URL}/mcp`)}">Add to Claude</a></p><p>In Claude, press <strong>Add</strong>, then <strong>Connect</strong>, and ${here ? "sign in the same way you just did, so it opens the same desk" : "sign in with Apple or your email"}.</p>`;
/** What to know about Claude before and after adding it. */
export const ONE_CONNECTOR = "A free Claude account has room for one connector you add yourself. If yours is taken, remove it first.";
export const ALWAYS_ALLOW = "Claude will ask what Desk may do. Choose <strong>Always allow</strong> for finding notes.";
