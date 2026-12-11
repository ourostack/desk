# Hosted Desk on Cloudflare

Hosted Desk runs on Cloudflare with zero idle container floor:

- **Gateway (`ouro-desk-hosted` at `https://desk.ouro.bot`):** Cloudflare Worker + scale-to-zero Cloudflare Container (`wrangler.jsonc`, reusing `hosted/Dockerfile`). Bills active seconds only and sends `SIGTERM` on idle alarm so unpushed desk commits flush to Git before sleep.
- **Webhook receiver (`ouro-desk-hooks` at `https://hooks.ouro.bot`):** Cloudflare Worker + Cloudflare D1 (`wrangler.hooks.jsonc`). No container needed; handles signature verification, 7-day retention, and delivery deduplication directly on D1 (`ouro-desk-hosted`, database ID `eda54708-ec25-4735-974f-ffd9f4c76658`).
- **Auth:** Runs out of the box with GitHub OAuth 2.1 + PKCE + CIMD (zero Azure/Entra resources). Entra External ID + D1 accounts remain optional when `DESK_ENTRA_*` and `DESK_D1_DATABASE_ID` are set.

## Deploy

`.github/workflows/hosted-deploy-cloudflare.yml` deploys both Workers after each successful "Desk release" run on `main` (and on manual `workflow_dispatch`), applying D1 migrations and verifying `/healthz` and OAuth metadata on `https://desk.ouro.bot` and `https://hooks.ouro.bot`.

To deploy manually:

```bash
wrangler d1 migrations apply ouro-desk-hosted --remote --config hosted/cloudflare/wrangler.hooks.jsonc
wrangler deploy --config hosted/cloudflare/wrangler.hooks.jsonc
wrangler deploy --config hosted/cloudflare/wrangler.jsonc
```

Set secrets with `wrangler secret put --config hosted/cloudflare/wrangler.jsonc`:
- `DESK_SIGNING_KEY` (required)
- `DESK_CLIENT_KEY` (also set on `wrangler.hooks.jsonc`)
- `DESK_APP_ID`, `DESK_APP_KEY_PEM`, `DESK_APP_CLIENT_ID`, `DESK_APP_CLIENT_SECRET` (for live GitHub App clone + push)
- `CLOUDFLARE_API_TOKEN` (only when enabling D1-backed multi-account Entra sign-in inside the container)

## Custom domains

`wrangler.jsonc` binds `desk.ouro.bot` and `wrangler.hooks.jsonc` binds `hooks.ouro.bot` via Cloudflare custom domains (`custom_domain: true`). Single-level subdomains such as `desk.ouro.bot`, `hooks.ouro.bot`, and `desk.ouroboros.bot` work with Cloudflare's free Universal SSL. Two-level subdomains such as `mcp.desk.ouroboros.bot` require Cloudflare Advanced Certificate Manager ($10/month); prefer `desk.ouro.bot` or `desk.ouroboros.bot` to keep the floor at zero.
