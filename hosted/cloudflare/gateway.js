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

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The answer when the gateway can't be reached yet: JSON-RPC for /mcp, OAuth's error shape for the rest.
export function notReady(pathname) {
  const message = "Hosted Desk is still starting. Try again in a few seconds.";
  const body = pathname.startsWith("/mcp")
    ? { jsonrpc: "2.0", error: { code: -32000, message, data: { code: "starting" } }, id: null }
    : { error: "temporarily_unavailable", error_description: message };
  return Response.json(body, { status: 503, headers: { "cache-control": "no-store", "retry-after": "5", "x-desk-error-code": "starting" } });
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

export function createGateway({ container, storage, env, log = console.log }) {
  // The timeout belongs to this object's lifetime, not the container's: an object that comes back to a running container sets it again.
  const keep = () => container.setInactivityTimeout(KEEP_MS).catch((error) => log(`inactivity timeout not set: ${error?.message ?? error}`));

  // The version whose code the container runs, kept in storage because it outlives this object. A container that runs another version, after a
  // deploy or a rollback, is stopped the way an idle one is, saves pushed first, and started again with this version's code.
  let started;
  let leaving = false;
  async function runsAnotherVersion() {
    const stored = started ?? (await storage.get("version"));
    return container.running && (started ?? stored) !== env.DESK_VERSION;
  }

  // One look at the gateway: undefined when it answers, otherwise why it doesn't.
  async function problem() {
    try {
      if (await runsAnotherVersion()) {
        if (!leaving) container.signal(15);
        leaving = true;
        return "stopping the version that ran before";
      }
      if (!container.running) {
        container.start(startOptions(env));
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
      await keep();
    } catch (error) {
      return error?.message ?? String(error);
    }
  }

  // True once the gateway answers, waiting at most `waitMs`. A container that exits
  // meanwhile (a failed start, another version, or the end of the idle stop below) is started again.
  async function ready(waitMs) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const reason = await Promise.race([problem(), pause(Math.min(PROBE_MS, deadline - Date.now())).then(() => "no answer yet")]);
      if (reason === undefined) return true;
      if (Date.now() + PROBE_EVERY_MS >= deadline) {
        log(`container not ready after ${waitMs} ms: ${reason}`);
        return false;
      }
      await pause(PROBE_EVERY_MS);
    }
  }

  async function fetch(request) {
    const url = new URL(request.url);
    await storage.setAlarm(Date.now() + SLEEP_AFTER_MS);
    if (!(await ready(START_WAIT_MS))) return notReady(url.pathname);
    // The port speaks plain HTTP inside the private link; host, path, headers and body pass unchanged.
    url.protocol = "http:";
    const headers = new Headers(request.headers);
    headers.set("x-forwarded-proto", "https");
    try {
      const answer = await container.getTcpPort(CONTAINER_PORT).fetch(new Request(url, { method: request.method, headers, body: request.body, redirect: "manual", ...(request.body ? { duplex: "half" } : {}) }));
      // The version that answered, so a deploy's check can tell the container was replaced too.
      const named = new Response(answer.body, answer);
      if (env.DESK_VERSION) named.headers.set("x-desk-version", env.DESK_VERSION);
      return named;
    } catch (error) {
      log(`forward failed: ${error?.message ?? error}`);
      return notReady(url.pathname);
    }
  }

  // Ten minutes after the last request: SIGTERM has the gateway push the desk before it exits (hosted/src/main.js).
  async function alarm() {
    if (!container.running) return;
    container.signal(15);
    log("container stopping after 10 idle minutes");
  }

  return { fetch, alarm, keep };
}
