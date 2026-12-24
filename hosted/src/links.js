// A small shared desk without sign-in: each person has a private link, and the front door (cloudflare/crews.js) turns its key into
// `/mcp/<alias>` before the request gets here. So this server trusts the alias in the path and never sees a key: run it only
// where nothing but that front door can reach it. DESK_CREW=on selects it, and then none of the sign-in routes exist.
import express from "express";

export const memberAuthor = (alias, issuer) => ({ name: alias, email: `${alias}@${new URL(issuer).hostname}` });

export function createLinksApp({ relay }) {
  const app = express();
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => res.type("text").send("ok"));
  app.all("/mcp/:alias", express.json({ limit: "4mb" }), (req, res) => relay.handle(req, res, { extra: { login: req.params.alias } }));
  app.use((_req, res) => res.status(404).set("x-desk-error-code", "route-not-found").type("text").send("Not found"));
  app.use((error, _req, res, _next) => res.status(error?.status ?? 500).set("x-desk-error-code", "body-unreadable").type("text").send("Could not read the request"));
  return app;
}
