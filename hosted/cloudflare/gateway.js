// How Hosted Desk's container wakes and sleeps (worker.js wires this up). createGateway is what the Durable Object does: it starts the container
// when a request finds it asleep, forwards requests to it, and stops it after ten idle minutes. answerPerson is what the Worker in front of it
// does for a browser. Kept apart from worker.js so Node can test it.
import { PAGE_HEADERS, startingPage } from "../src/auth/pages.js";

const CONTAINER_PORT = 8080;
const SLEEP_AFTER_MS = 10 * 60_000;
// Cloudflare evicts an idle Durable Object within minutes and stops its container soon after, unless it is told how long to keep it. This
// outlasts SLEEP_AFTER_MS, so it is always alarm() that stops the container, with SIGTERM and the time to push desk commits.
const KEEP_MS = SLEEP_AFTER_MS + 5 * 60_000;
// A person sees the starting page after the first wait. Every request is held for the second, far longer than a start.
const PAGE_AFTER_MS = 3_000;
const START_WAIT_MS = 100_000;
const PROBE_EVERY_MS = 350;
// One look at a booting container can hang; the next may not.
const PROBE_MS = 5_000;

const FORWARDED_ENV_KEYS = [
  "DESK_PUBLIC_URL",
  "DESK_SIGNING_KEY",
  "DESK_SIGNING_KEY_PREVIOUS",
  "DESK_SIGNING_KEY_PREVIOUS_UNTIL",
  "DESK_CLIENT_KEY",
  "DESK_APP_ID",
  "DESK_APP_KEY_PEM",
  "DESK_APP_CLIENT_ID",
  "DESK_APP_CLIENT_SECRET",
  "DESK_REPO",
  "DESK_CREW",
  "DESK_ALLOWED_LOGINS",
  "DESK_REDIRECTS",
  "DESK_MULTI_TENANT",
  "DESK_SHADOW_DESK_DIR",
  "DESK_D1_DATABASE_ID",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "DESK_ENTRA_TENANT_ID",
  "DESK_ENTRA_SUBDOMAIN",
  "DESK_ENTRA_CLIENT_ID",
  "DESK_ENTRA_CLIENT_SECRET",
  "DESK_ACCOUNTS_ENDPOINT",
  "DESK_GITHUB_SIGNIN",
  "DESK_GITHUB_ACCOUNTS",
  "DESK_GITHUB_LOGINS",
  "DESK_LEGACY_CUTOFF",
];

// The gateway's code comes with the Worker (deploy.sh puts it among the assets), so one deploy changes both and neither can run beside another
// version's half. The image supplies Node, Git and gh. The object hands the code over itself: for minutes after a deploy the public address can
// still answer a container without it. A handover that fails ends the container, and ready() starts it again.
const RUN_CODE = `set -e
mkdir -p /tmp/app && cd /tmp/app
node -e '
let taken = false;
require("node:http").createServer((request, response) => {
  if (request.method !== "PUT" || taken) return response.writeHead(503, taken ? {} : { "x-desk-needs-code": "1" }).end();
  taken = true;
  require("node:stream/promises").pipeline(request, require("node:fs").createWriteStream("code.tgz"), { signal: AbortSignal.timeout(20000) })
    .then(() => response.writeHead(204, { connection: "close" }).end(() => process.exit(0)), (error) => { console.error("gateway code:", error.message); process.exit(1); });
}).listen(process.env.PORT)'
tar -xzf code.tgz
exec node hosted/src/main.js`;

function startOptions(env) {
  const code = env.DESK_VERSION
    ? { DESK_VERSION: env.DESK_VERSION, DESK_PLUGIN_DIR: "/tmp/app/plugins/desk" }
    : {};
  return {
    enableInternet: true,
    env: { ...containerEnv(env), ...code },
    ...(env.DESK_VERSION ? { entrypoint: ["/usr/bin/tini", "--", "sh", "-c", RUN_CODE] } : {}),
  };
}

function containerEnv(env) {
  const out = {
    NODE_ENV: "production",
    PORT: String(CONTAINER_PORT),
    DESK_PLUGIN_DIR: "/app/plugins/desk",
    DESK_CLONE_DIR: "/data/desk",
  };
  for (const key of FORWARDED_ENV_KEYS) {
    if (typeof env[key] === "string" && env[key].length > 0) out[key] = env[key];
  }
  return out;
}

// How Cloudflare refuses a start when max_instances containers already run. It says so some ten seconds after the start. The second wording is
// the one its own library (@cloudflare/containers) looks for.
const NO_ROOM = /maximum number of running container instances exceeded|no container instance that can be provided/i;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The answer when the gateway can't be reached yet: JSON-RPC for /mcp, OAuth's error shape for the rest. Only Hosted Desk's own check is told
// "busy": the desks people use needed the room.
export function notReady(pathname, code = "starting") {
  const message = code === "busy" ? "The desks people use have all the room. Try again in a few minutes." : "Hosted Desk is still starting. Try again in a few seconds.";
  const body = pathname.startsWith("/mcp")
    ? { jsonrpc: "2.0", error: { code: -32000, message, data: { code } }, id: null }
    : { error: "temporarily_unavailable", error_description: message };
  return Response.json(body, { status: 503, headers: { "cache-control": "no-store", "retry-after": "5", "x-desk-error-code": code } });
}

// What the gateway says to an MCP call that carries no sign-in, said here so that it wakes nothing: Claude makes such a call each time someone
// opens it with a connector that needs signing in again. Undefined for a call that carries one, which only the gateway can judge.
export function signInFirst(request, resource) {
  if (request.headers.get("authorization")) return undefined;
  const { origin, pathname } = new URL(resource);
  const message = "Missing Authorization header";
  const challenge = `Bearer error="invalid_token", error_description="${message}", resource_metadata="${origin}/.well-known/oauth-protected-resource${pathname}"`;
  return Response.json({ error: "invalid_token", error_description: message }, { status: 401, headers: { "www-authenticate": challenge } });
}

export const isPerson = (request) => request.method === "GET" && (request.headers.get("accept") ?? "").includes("text/html");

// Answers a browser, showing the starting page while the gateway wakes. `forward` sends a request to the Durable Object. It runs in the Worker,
// because a Durable Object whose container is booting sends nothing until the boot is over. A health check wakes the gateway, not the person's
// own request: a sign-in callback works only once, so it is sent only to a gateway that is awake.
export async function answerPerson(request, forward) {
  const awake = forward(new Request(new URL("/healthz", request.url))).then((answer) => answer.ok, () => false);
  if (await Promise.race([awake, pause(PAGE_AFTER_MS)])) return forward(request);
  const page = startingPage();
  const text = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(text.encode(page.opening));
      const end = (await awake) ? page.ready : page.late;
      try {
        controller.enqueue(text.encode(end));
        controller.close();
      } catch {
        // The person closed the page.
      }
    },
  });
  return new Response(body, { status: 503, headers: { ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8", "retry-after": "5", "x-desk-error-code": "starting" } });
}

// A desk people use gets `makeRoom`, which ends the check's container before this one starts: Cloudflare takes ten seconds to say there is no
// room. The check's own desk gets `givesWay` instead: it ends when asked, or once every run using it says it has finished (DELETE), so it takes
// up room only while it is used. It ends at once, because its saves are made up.
export function createGateway({ container, storage, env, makeRoom, givesWay = false, log = console.log }) {
  // The timeout belongs to this object's lifetime, not the container's: an object that comes back to a running container sets it again.
  const keep = () => container.setInactivityTimeout(KEEP_MS).catch((error) => log(`inactivity timeout not set: ${error?.message ?? error}`));

  // The version whose code the container runs, kept in storage because it outlives this object. A container that runs another version, after a
  // deploy or a rollback, is stopped the way an idle one is, saves pushed first, and started again with this version's code.
  let started;
  let leaving = false;
  let refused = false;
  function stop(why) {
    if (!leaving) container.signal(15);
    leaving = true;
    log(`container stopping: ${why}`);
  }
  async function runsAnotherVersion() {
    const stored = started ?? (await storage.get("version"));
    return container.running && (started ?? stored) !== env.DESK_VERSION;
  }

  // One look at the gateway: undefined when it answers, otherwise why it doesn't.
  async function problem() {
    try {
      if (container.running && leaving) return "stopping";
      if (await runsAnotherVersion()) {
        stop("it runs another version");
        return "stopping the version that ran before";
      }
      if (!container.running) await makeRoom?.();
      // Asked again, because another look may have started it while this one waited for room.
      if (!container.running) {
        container.start(startOptions(env));
        container.monitor().catch((error) => {
          refused = NO_ROOM.test(error?.message ?? error);
          log(`container ended: ${error?.message ?? error}`);
        });
        leaving = false;
        started = env.DESK_VERSION;
        log("container starting");
        await storage.put("version", started);
      }
      const probe = await container.getTcpPort(CONTAINER_PORT).fetch("http://container/healthz");
      await probe.body?.cancel();
      if (probe.headers.has("x-desk-needs-code")) {
        const code = await env.ASSETS.fetch(`https://assets/code/${env.DESK_VERSION}.tgz`);
        if (!code.ok) return `gateway code: HTTP ${code.status}`;
        await container.getTcpPort(CONTAINER_PORT).fetch("http://container/code", { method: "PUT", body: code.body });
        return "unpacking the gateway's code";
      }
      if (!probe.ok) return `healthz HTTP ${probe.status}`;
      refused = false;
      await keep();
    } catch (error) {
      return error?.message ?? String(error);
    }
  }

  // True once the gateway answers, waiting at most `waitMs`. A container that exits
  // meanwhile (a failed start, another version, or the end of the idle stop below) is started again, unless `gaveWay` says not to. The check's
  // own desk doesn't ask twice for room, because a desk people use may be asking for it too.
  async function ready(waitMs, gaveWay) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      if ((givesWay && refused) || (await gaveWay())) return false;
      const reason = await Promise.race([problem(), pause(Math.min(PROBE_MS, deadline - Date.now())).then(() => "no answer yet")]);
      if (reason === undefined) return true;
      if (Date.now() + PROBE_EVERY_MS >= deadline) {
        log(`container not ready after ${waitMs} ms: ${reason}`);
        return false;
      }
      await pause(PROBE_EVERY_MS);
    }
  }

  // The check's runs that use this desk, and those it was taken from, each with the time. A run names itself in x-desk-check.
  const recent = async (key) => Object.fromEntries(Object.entries((await storage.get(key)) ?? {}).filter(([, at]) => Date.now() - at < SLEEP_AFTER_MS));

  async function finished(run) {
    const { [run]: _, ...others } = await recent("runs");
    await storage.put("runs", others);
    if (container.running && Object.keys(others).length === 0) await container.destroy();
    return new Response(null, { status: 204 });
  }

  async function giveWay() {
    if (!container.running) return;
    await storage.put("gaveWay", { ...(await recent("gaveWay")), ...(await recent("runs")) });
    await storage.put("runs", {});
    log("container ended: a desk people use may need the room");
    await container.destroy();
  }

  async function fetch(request) {
    const url = new URL(request.url);
    const run = givesWay ? request.headers.get("x-desk-check") : undefined;
    if (run && request.method === "DELETE") return finished(run);
    const gaveWay = async () => Boolean(run) && run in (await recent("gaveWay"));
    if (run && !(await gaveWay())) await storage.put("runs", { ...(await recent("runs")), [run]: Date.now() });
    await storage.setAlarm(Date.now() + SLEEP_AFTER_MS);
    if (givesWay) refused = false;
    if (!(await ready(START_WAIT_MS, gaveWay))) return notReady(url.pathname, givesWay && (refused || (await gaveWay())) ? "busy" : undefined);
    // The port speaks plain HTTP inside the private link; host, path, headers and body pass unchanged.
    url.protocol = "http:";
    const headers = new Headers(request.headers);
    headers.set("x-forwarded-proto", "https");
    try {
      const answer = await container.getTcpPort(CONTAINER_PORT).fetch(new Request(url, { method: request.method, headers, body: request.body, redirect: "manual", ...(request.body ? { duplex: "half" } : {}) }));
      // The version that answered, so a deploy's check can tell the container was replaced too.
      if (!answer.ok && (await gaveWay())) return notReady(url.pathname, "busy");
      const named = new Response(answer.body, answer);
      if (env.DESK_VERSION) named.headers.set("x-desk-version", env.DESK_VERSION);
      return named;
    } catch (error) {
      log(`forward failed: ${error?.message ?? error}`);
      return notReady(url.pathname, (await gaveWay()) ? "busy" : undefined);
    }
  }

  // Ten minutes after the last request: SIGTERM has the gateway push the desk before it exits (hosted/src/main.js).
  async function alarm() {
    if (container.running) stop("10 idle minutes");
  }

  return { fetch, alarm, keep, giveWay };
}
