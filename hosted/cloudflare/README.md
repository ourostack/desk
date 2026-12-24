# Hosted Desk on Cloudflare

Hosted Desk runs on Cloudflare with zero idle container floor:

- **Gateway (`ouro-desk-hosted` at `https://desk.ouro.bot`):** a Worker and a scale-to-zero container (`wrangler.jsonc`) that bills active seconds only. `worker.js` serves the front page and the pages' assets itself. Everything else goes to `gateway.js`, which starts the container when it's asleep. Meanwhile a person sees a page that carries on by itself, and a client is held until the gateway answers. Ten minutes after the last request it stops the container with SIGTERM, which has the gateway push the desk first.
- **Webhook receiver (`ouro-desk-hooks` at `https://hooks.ouro.bot`):** Cloudflare Worker + Cloudflare D1 (`wrangler.hooks.jsonc`). No container needed; handles signature verification, 7-day retention, and delivery deduplication directly on D1 (`ouro-desk-hosted`, database ID `eda54708-ec25-4735-974f-ffd9f4c76658`).
- **Auth:** Runs out of the box with GitHub OAuth 2.1 + PKCE + CIMD (zero Azure/Entra resources). Entra External ID + D1 accounts remain optional when `DESK_ENTRA_*` and `DESK_D1_DATABASE_ID` are set.

## Deploy

[`deploy.sh`](deploy.sh) puts the checked-out commit live at both addresses and fails unless both then answer with it. The [deploy workflow](../../.github/workflows/hosted-deploy-cloudflare.yml) runs it on `main` after each Desk release and each change to `hosted/`; run it by hand the same way. A run without a token fails, so a green run always means a deploy.

- **What is live:** the `x-desk-version` header on `https://desk.ouro.bot/` and `https://hooks.ouro.bot/healthz` names the commit. Neither address wakes the container.
- **When it breaks:** the [live check](../../.github/workflows/hosted-live-check.yml) starts Hosted Desk twice a day as an MCP client does, and opens a `hosted-desk-alert` issue if it doesn't start or runs a commit more than a day behind `main`.
- **The gateway's code** travels with the Worker, as `/code/<commit>.tgz`, and the container unpacks it when it starts. A container that is already running keeps its code until it next stops, so a deploy doesn't end a session.
- **The container's image** supplies Node, Git and `gh`. After changing `hosted/Dockerfile`, or `containers` in `wrangler.jsonc`, publish it with `wrangler deploy --config hosted/cloudflare/wrangler.jsonc`, then run `deploy.sh` again.
- **The token** is `CLOUDFLARE_API_TOKEN` in the `hosted-cloudflare` GitHub environment, which only `main` can use. It needs Workers Scripts Edit. A commit with a new D1 migration also needs D1 Edit, and publishing the image needs Containers Edit; without them those steps fail and nothing after them runs.
- **Roll back** with `wrangler versions deploy <version id>@100% --config hosted/cloudflare/wrangler.jsonc`; `wrangler versions list` names the ids. Disable the deploy workflow first, or the next change to `main` replaces the version you put back.

Set secrets with `wrangler secret put --config hosted/cloudflare/wrangler.jsonc`:
- `DESK_SIGNING_KEY` (required)
- `DESK_CLIENT_KEY` (also set on `wrangler.hooks.jsonc`)
- `DESK_APP_ID`, `DESK_APP_KEY_PEM`, `DESK_APP_CLIENT_ID`, `DESK_APP_CLIENT_SECRET` (for live GitHub App clone + push)
- `CLOUDFLARE_API_TOKEN` (only when enabling D1-backed multi-account Entra sign-in inside the container)

## Custom domains

`wrangler.jsonc` binds `desk.ouro.bot` and `wrangler.hooks.jsonc` binds `hooks.ouro.bot` via Cloudflare custom domains (`custom_domain: true`). Single-level subdomains such as `desk.ouro.bot`, `hooks.ouro.bot`, and `desk.ouroboros.bot` work with Cloudflare's free Universal SSL. Two-level subdomains such as `mcp.desk.ouroboros.bot` require Cloudflare Advanced Certificate Manager ($10/month); prefer `desk.ouro.bot` or `desk.ouroboros.bot` to keep the floor at zero.
