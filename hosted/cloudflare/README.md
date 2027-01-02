# Hosted Desk on Cloudflare

Hosted Desk runs on Cloudflare with zero idle container floor:

- **Gateway (`ouro-desk-hosted` at `https://desk.ouro.bot`):** a Worker and a scale-to-zero container (`wrangler.jsonc`) that bills active seconds only. `worker.js` serves the front page and the pages' assets itself. Everything else goes to `gateway.js`, which starts the container when it's asleep. Meanwhile a person sees a page that carries on by itself, and a client is held until the gateway answers. Ten minutes after the last request it stops the container with SIGTERM, which has the gateway push the desk first.
- **Webhook receiver (`ouro-desk-hooks` at `https://hooks.ouro.bot`):** Cloudflare Worker + Cloudflare D1 (`wrangler.hooks.jsonc`). No container needed; handles signature verification, 7-day retention, and delivery deduplication directly on D1 (`ouro-desk-hosted`, database ID `eda54708-ec25-4735-974f-ffd9f4c76658`).
- **Auth:** Runs out of the box with GitHub OAuth 2.1 + PKCE + CIMD (zero Azure/Entra resources). Entra External ID + D1 accounts remain optional when `DESK_ENTRA_*` and `DESK_D1_DATABASE_ID` are set.

## Deploy

[`deploy.sh`](deploy.sh) puts the checked-out commit live at all three addresses, then has [`save-check.mjs`](../infra/save-check.mjs) use it as a person's agent does: sign in, save, find the save on GitHub, and read one card from the real desk. If that fails twice, or any step after the first address changed fails, whatever changed goes back to the version it ran before, that version gets the same check with 3 minutes for each call, and the script fails. GitHub not answering this machine, or a connection to the desk that can't be made, is no reason to go back until it has lasted 15 minutes. It needs a machine with the check's sign-in and `gh`, so run it by hand: the [deploy workflow](../../.github/workflows/hosted-deploy-cloudflare.yml) has neither.

- **The check's desk** is made up, as big and as busy as a real one ([`make-check-desk.mjs`](../infra/make-check-desk.mjs)), in a private repository, `DESK_CHECK_REPO`. A request with an `x-desk-check` header reaches it, in a container of its own; everything else, sign-in included, is the same path.
- **The check's Crew** is made up too: the one called `check` in `CREWS`, on a private repository. Its link is in `~/.ouro/hosted-check-crew.json`, readable only by its owner. The check opens it after its own desk has stopped, so a run needs one container at a time.
- **Room for it:** `max_instances` counts running containers. The check ends its own as soon as its last run finishes. A desk people use ends the check's container before it starts, so it never waits for that room, and the check prints `BUSY` instead of failing; `deploy.sh` then asks again until it gets a real answer. No other desk is ever stopped to make room.
- **Nobody cut off:** with `CLOUDFLARE_LOGS_TOKEN` set (a token with Workers Observability read; `CLOUDFLARE_API_TOKEN` needs D1 read too), `deploy.sh` waits before each Worker changes until [`connected.mjs`](../infra/connected.mjs) says nobody is connected, for about 20 minutes. Anyone using hosted Desk holds every one of these deploys, so on a busy day, try again at a quiet hour. It reads the containers' log, and when the Worker without containers, which also serves the desks in `MOVED`, last noted a person using it. It can't tell unless it could read both, and every version of that Worker that was live in those minutes has said that it notes who uses it.
- **The outage watch** runs `save-check.mjs --watch` every hour, long after the container has gone to sleep, so every run is a cold start. Twice a day it adds `--real`.
- **The sign-in** comes from `node hosted/infra/mcp-probe.mjs connect --url https://desk.ouro.bot/mcp --name hosted-check`, approved in a signed-in browser. Each run renews it, and it opens the real desk, so keep it in that owner-only file.
- **What is live:** the `x-desk-version` header on `https://desk.ouro.bot/`, `https://crew.ouro.bot/` (a 404 by design) and `https://hooks.ouro.bot/healthz` names the commit. None of them wakes a container. Nor does an MCP call without a sign-in: the Worker sends the gateway's own 401.
- **A new address** in `routes` is not attached by `deploy.sh`. Attach it once, before the deploy that checks it, with a token that also has Workers Routes Edit on the zone.
- **The gateway's code** travels with the Worker, as the asset `/code/<commit>.tgz`, and the Worker hands it to the container when it starts. After a deploy or a rollback, the next request stops a container that runs another version, which pushes its saves first, and starts it again.
- **The container's image** supplies Node, Git and `gh`. After changing `hosted/Dockerfile`, or `containers` in `wrangler.jsonc`, publish it with `wrangler deploy --config hosted/cloudflare/wrangler.jsonc`, then run `deploy.sh` again.
- **The token** is `CLOUDFLARE_API_TOKEN` in the `hosted-cloudflare` GitHub environment, which only `main` can use. It needs Workers Scripts Edit. A commit with a new D1 migration also needs D1 Edit, and publishing the image needs Containers Edit; without them those steps fail and nothing after them runs.
- **Roll back** by hand with `wrangler rollback <version id> --config hosted/cloudflare/wrangler.jsonc -y -m "<why>"`; `wrangler versions list` names the ids. (`wrangler versions deploy` refuses a version whose secrets had other values than now.) Each version keeps the secrets it was made with, `MOVED` too: `e41d6036-bc15-49bd-b520-7a791ac9d435` and older send the Crew `home` back to its container. This and `deploy.sh`'s own rollback restore the code and the settings. The container's image and the D1 schema stay as they are, so after publishing an image check it with `deploy.sh`, and to undo one publish the old one.

Set secrets with `wrangler secret put --config hosted/cloudflare/wrangler.jsonc`:
- `DESK_SIGNING_KEY` (required)
- `DESK_CLIENT_KEY` (also set on `wrangler.hooks.jsonc`)
- `DESK_APP_ID`, `DESK_APP_KEY_PEM`, `DESK_APP_CLIENT_ID`, `DESK_APP_CLIENT_SECRET` (for live GitHub App clone + push)
- `CREWS` (small Crews reached by private link at `crew.ouro.bot`; see [`../README.md`](../README.md#a-small-shared-desk-by-private-link))
- `MOVED` (the Crews in `CREWS` that the Worker without containers answers; none when it isn't set)
- `CLOUDFLARE_API_TOKEN` (only when enabling D1-backed multi-account Entra sign-in inside the container)

## Custom domains

`wrangler.jsonc` binds `desk.ouro.bot` and `wrangler.hooks.jsonc` binds `hooks.ouro.bot` via Cloudflare custom domains (`custom_domain: true`). Single-level subdomains such as `desk.ouro.bot`, `hooks.ouro.bot`, and `desk.ouroboros.bot` work with Cloudflare's free Universal SSL. Two-level subdomains such as `mcp.desk.ouroboros.bot` require Cloudflare Advanced Certificate Manager ($10/month); prefer `desk.ouro.bot` or `desk.ouroboros.bot` to keep the floor at zero.
