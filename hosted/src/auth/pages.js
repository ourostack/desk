// The few HTML pages the gateway shows a browser during sign-in. Every value
// put into a page is HTML-escaped, and every page refuses to be framed.

export const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Ouro UI's plain page (ui.ouroboros.bot/docs/static-css/), so no page here writes its own layout; brand.css sets only its tokens. The heading
// is the title without the site's name.
export const document = (title, body, after = "") =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${escapeHtml(title)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">${["ouro/ouro-base", "ouro/ouro-theme", "ouro/ouro-plain", "brand"].map((name) => `<link rel="stylesheet" href="/assets/${name}.css">`).join("")}</head><body class="ouro-site" data-ouro-allow="fragment-focus" data-ouro-allow-why="These pages run no scripts, and no link opens one at a place on it."><main class="ouro-page"><img src="/assets/desk-logo.png" width="80" height="80" alt=""><h1>${escapeHtml(title.replace(/ · Hosted Desk$/, ""))}</h1>${body}</main>${after}</body></html>`;

// A page holding one message, under its own `title`.
export const page = (status, message, title = "Hosted Desk", code) => ({ status, html: document(title, `<p>${escapeHtml(message)}</p>`), ...(code === undefined ? {} : { code }) });

// What a browser gets while Hosted Desk starts (cloudflare/gateway.js). `opening` is sent at once and the response stays open; `ready` or
// `late` ends it, and its refresh opens the same address again, so the page carries on by itself without a script.
export function startingPage() {
  const [opening, closing] = document(
    "Starting Hosted Desk",
    `<p>This can take a minute. Keep this page open and you'll continue automatically.</p><progress aria-label="Starting Hosted Desk"></progress>`,
  ).split("</main>");
  const end = (seconds, note = "") => `${note}<meta http-equiv="refresh" content="${seconds}"></main>${closing}`;
  return { opening, ready: end(0), late: end(5, "<p>It's taking longer than usual. Trying again.</p>") };
}

// Asks the person whether this client may sign in. Approve posts the sealed
// request back to the gateway, which only then sends the browser on to sign in.
// `clientHost`, for a client known by its metadata document's URL, is that
// URL's host, shown above the name the document gives itself.
//
// `signIn` says where sign-in goes. Without it (today's gateway, with no Ouro
// tenant configured) the page offers GitHub alone. With `{ entra: true }` the
// page offers the Ouro tenant ("Apple or email"), plus a second button for
// GitHub only when `github` (the fallback) is on; that button posts the same
// form with `method=github`.
export function consentPage({ clientName, clientHost, redirectUri, consent, signIn }) {
  const name = typeof clientName === "string" && clientName.trim() !== "" ? clientName : "an app";
  const host = new URL(redirectUri).host;
  const from = clientHost ? `<p>From <strong>${escapeHtml(clientHost)}</strong></p>` : "";
  const field = `<input type="hidden" name="consent" value="${escapeHtml(consent)}">`;
  const title = "Approve connection · Hosted Desk";
  if (!signIn?.entra) {
    return {
      status: 200,
      html: document(
        title,
        from +
          `<p>Connect ${escapeHtml(name)} to Hosted Desk? After you sign in with GitHub, it will be sent to ${escapeHtml(host)}.</p>` +
          `<form method="post" action="/oauth/consent">${field}<button class="ouro-button" type="submit">Approve</button></form>`,
      ),
    };
  }
  const github = signIn.github ? `<button class="ouro-button ouro-button-secondary" type="submit" name="method" value="github">Continue with GitHub</button>` : "";
  return {
    status: 200,
    html: document(
      title,
      from +
        `<p>Connect ${escapeHtml(name)} to Hosted Desk? After you sign in, it will be sent to ${escapeHtml(host)}.</p>` +
        `<form method="post" action="/oauth/consent">${field}<div class="ouro-button-row"><button class="ouro-button" type="submit" name="method" value="entra">Continue with Apple or email</button>${github}</div></form>`,
    ),
  };
}

// Pages for sign-in through the Ouro tenant and for invites.
export const startingUpPage = () => page(503, "Sign-in is starting up. Please try again shortly.", "Sign-in is starting up · Hosted Desk", "signin-starting-up");
export const signInUnavailablePage = () =>
  page(503, "Sign-in can't be completed right now. Please try again shortly, starting again from Claude.", "Sign-in unavailable · Hosted Desk", "signin-unavailable");
export const startAgainPage = () =>
  page(400, "This sign-in link has expired, or it was started in another browser. Start again from Claude.", "Sign-in link expired · Hosted Desk", "signin-link-invalid");
export const inviteOnlyPage = () =>
  page(403, "Hosted Desk is invite-only. Open your invite link in this browser first, then start again from Claude.", "Invite required · Hosted Desk", "invite-required");
export const inviteRefusedPage = () =>
  page(403, "This invite has already been used or has expired. Ask for a new invite.", "Invite already used or expired · Hosted Desk", "invite-refused");
export const accessOffPage = () => page(403, "Desk access is turned off for this account.", "Desk access is off · Hosted Desk", "access-off");
export const noDeskPage = () =>
  page(403, "There is no desk for this account yet on this Hosted Desk.", "No desk yet · Hosted Desk", "desk-not-found");
export const inviteInvalidPage = () =>
  page(404, "This invite link isn't valid: it may have expired or already been used. Ask for a new invite.", "Invite link not valid · Hosted Desk", "invite-invalid");
export const invitePage = ({ issuer } = {}) => ({
  status: 200,
  html: document(
    "You're invited to Hosted Desk",
    "<p>You're invited to Hosted Desk.</p>" +
      `<p>In Claude, add a custom connector${issuer ? ` with the URL <strong>${escapeHtml(new URL("/mcp", issuer).href)}</strong>` : ""}, then connect it and sign in with Apple or email in this browser. Your invite is used the first time you sign in.</p>`,
  ),
});

// Public read-only front door served at GET /. Explains how to connect an MCP
// client to this gateway and exposes OAuth discovery links without leaking
// account data or writing any state.
export const landingPage = ({ issuer, resource, unavailable, entra = false } = {}) => {
  const mcpUrl = resource || (issuer ? new URL("/mcp", issuer).href : "/mcp");
  const statusLine = unavailable
    ? `<p><strong>Status:</strong> ${escapeHtml(unavailable)}</p>`
    : `<p><strong>Status:</strong> Ready for MCP connections (${entra ? "Ouro account or GitHub sign-in" : "GitHub sign-in"}).</p>`;
  return {
    status: 200,
    html: document(
      "Hosted Desk",
      `<p>Remote MCP gateway for Desk. Connect Claude, ChatGPT, or any OAuth 2.1 MCP client to keep tracks, tasks, and lessons in Git.</p>` +
        `<p><strong>MCP endpoint:</strong> <code>${escapeHtml(mcpUrl)}</code></p>` +
        statusLine +
        `<p><a href="/.well-known/oauth-authorization-server">OAuth metadata</a> · <a href="/healthz">Health</a></p>`,
    ),
  };
};

// Keeps a page out of frames and caches, and lets it load only its own images and styles.
export const PAGE_HEADERS = {
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'self'; frame-ancestors 'none'",
};

// Sends a page with PAGE_HEADERS, plus any `headers` the page carries.
export function sendPage(res, { status, html, code, headers = {} }) {
  res
    .status(status)
    .set({
      ...headers,
      ...(code === undefined ? {} : { "x-desk-error-code": code }),
      ...PAGE_HEADERS,
    })
    .type("html")
    .send(html);
}
