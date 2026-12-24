#!/usr/bin/env node
// Uses hosted Desk the way a person's agent does, and says whether it works: signs in, saves to a made-up desk (make-check-desk.mjs), and finds
// the save on GitHub's main. A container that has been asleep starts for it, and someone else pushes to the desk meanwhile. deploy.sh runs it on
// each new version, and the outage watch every hour.
//
//   node hosted/infra/save-check.mjs [--real] [--watch] [--version <commit>]
//
// --version is the commit that has to answer; without it, whatever is live. --real also opens the desk people use and reads one card there,
// writing nothing. --watch also keeps the time of the last good run in ~/.ouro/hosted-desk-check.last-good, and compares what is live with main
// a day ago. It prints one line: OK, BEHIND (it works, but is due a deploy), DOWN (exit 1), or BUSY (exit 75) when the desks people use have all
// the room, which says nothing about whether it works: run it again later. The sign-in is ~/.ouro/probe-hosted-check.json,
// made by `mcp-probe.mjs connect --name hosted-check`; it opens the real desk too. GitHub is read with gh. Nothing a desk holds is printed.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const DESK = "arimendelow/hosted-desk-check";
const CARD = "checks/save-check/task.md";
const VERSIONED = ["https://desk.ouro.bot/", "https://hooks.ouro.bot/healthz"];
// MCP clients give up on a call after 60 seconds.
const CALL_MS = 60_000;
const SIGN_IN = join(homedir(), ".ouro", "probe-hosted-check.json");
const args = process.argv.slice(2);

const run = promisify(execFile);
const oneLine = (text) => text.replace(/\s+/g, " ").trim();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Tried three times: GitHub being slow to answer this machine says nothing about hosted Desk.
async function gh(...rest) {
  for (let left = 2; ; left -= 1) {
    try {
      return (await run("gh", ["api", ...rest], { timeout: 30_000, maxBuffer: 1 << 26 })).stdout;
    } catch (error) {
      if (left === 0) throw new Error(`GitHub did not answer this machine: ${error.stderr || error.message}`);
      await pause(5_000);
    }
  }
}
const step = (name, work) => work.catch((error) => {
  throw Object.assign(new Error(`${name}: ${error.message}`), { busy: error.busy });
});
async function ask(url, options) {
  const answer = await fetch(url, options);
  if (answer.headers.get("x-desk-error-code") === "busy") throw Object.assign(new Error("the desks people use have all the room"), { busy: true });
  return answer;
}

// Waits until the container runs the version being checked: for minutes after a deploy Cloudflare still sends some requests to the one before. A
// container that doesn't start fails at once.
async function rightVersion(origin, headers) {
  for (const until = Date.now() + 300_000; ; await pause(5_000)) {
    const wanted = args[args.indexOf("--version") + 1 || args.length] ?? (await fetch(origin, { signal: AbortSignal.timeout(30_000) })).headers.get("x-desk-version");
    const answer = await ask(`${origin}/healthz`, { headers, signal: AbortSignal.timeout(120_000) });
    if (!answer.ok) throw new Error(`the container did not start: HTTP ${answer.status}`);
    const answered = answer.headers.get("x-desk-version");
    if (answered === wanted) return;
    if (Date.now() > until) throw new Error(`the container runs ${answered}, not ${wanted}`);
  }
}

// A session with the desk that `route` picks, signed in afresh. Returns `call(tool, input)`, which resolves with the answer's text.
async function open(route) {
  const saved = JSON.parse(readFileSync(SIGN_IN, "utf8"));
  const { origin } = new URL(saved.url);
  await rightVersion(origin, route);
  const signedIn = await ask(`${origin}/token`, {
    method: "POST",
    headers: route,
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: saved.clientInformation.client_id, refresh_token: saved.tokens.refresh_token, resource: saved.url }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!signedIn.ok) throw new Error(`sign-in answered HTTP ${signedIn.status}`);
  const tokens = await signedIn.json();
  const temporary = `${SIGN_IN}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify({ ...saved, tokens: { ...saved.tokens, ...tokens } }), { mode: 0o600 });
  renameSync(temporary, SIGN_IN);

  const headers = { ...route, authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  let id = 0;
  const post = async (message) => {
    const answer = await ask(saved.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...message }), signal: AbortSignal.timeout(CALL_MS) });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`${message.method} answered HTTP ${answer.status}`);
    if (message.id === undefined) return undefined;
    headers["mcp-session-id"] ??= answer.headers.get("mcp-session-id");
    const { result, error } = JSON.parse(text.startsWith("{") ? text : text.split("\n").findLast((line) => line.startsWith("data: ")).slice(6));
    if (error) throw new Error(`${message.method} answered ${error.code}`);
    return result;
  };
  await post({ id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "hosted-desk-check", version: "1" } } });
  await post({ method: "notifications/initialized" });
  return async (name, input) => {
    const result = await post({ id: ++id, method: "tools/call", params: { name, arguments: input } });
    const text = result.content[0].text;
    if (result.isError) throw new Error(`${name} was refused: ${/"code": *"([\w-]+)"/.exec(text)?.[1] ?? "no code"}`);
    return text;
  };
}

// Someone else saving to the desk while it starts.
async function pushMeanwhile(id) {
  const path = `repos/${DESK}/contents/checks/busy.md`;
  const sha = await gh(path, "--jq", ".sha").catch(() => "");
  await gh("-X", "PUT", path, "-f", "message=Someone else saves", "-f", `content=${Buffer.from(id).toString("base64")}`, ...(sha ? ["-f", `sha=${sha.trim()}`] : []));
}

async function save(route) {
  const id = randomUUID();
  const busy = pushMeanwhile(id).catch(() => {});
  const call = await step("sign in", open(route));
  // One section per machine and hour, so the card stays small and two runs don't write over each other.
  const heading = `${hostname()} ${new Date().getUTCHours()}h`;
  await step("save", call("task_update", { track: "checks", slug: "save-check", replace_section: { heading, markdown: id } }));
  await busy;
  for (const until = Date.now() + 90_000; ; await pause(3_000)) {
    if ((await step("read GitHub", gh(`repos/${DESK}/contents/${CARD}?ref=main`, "-H", "accept: application/vnd.github.raw"))).includes(id)) break;
    if (Date.now() > until) throw new Error("save: it said it saved, but the save did not reach GitHub's main within 90 s");
  }
  if (!(await step("read back", call("desk_context", { track: "checks", slug: "save-check" }))).includes(id)) throw new Error("read back: the desk doesn't show its own save");
}

async function readReal() {
  // desk_status answers before the desk has opened, without its tasks; so GitHub names the card, and reading it waits.
  const track = "desk-plugin";
  const slug = (await step("the real desk, list its cards", gh(`repos/arimendelow/desk/contents/${track}`, "--jq", '[.[] | select(.type == "dir" and (.name | test("^[a-z]"))) | .name][0]'))).trim();
  const call = await step("the real desk, sign in", open({}));
  await step("the real desk, read a card", call("desk_context", { track, slug }));
}

// Why what is live isn't main of a day ago, or undefined when it is.
async function behind() {
  const dayAgo = new Date(Date.now() - 24 * 3_600_000).toISOString();
  try {
    const due = (await gh("-X", "GET", "repos/ourostack/desk/commits", "-f", "sha=main", "-f", "per_page=1", "-f", `until=${dayAgo}`, "--jq", ".[0].sha")).trim();
    for (const url of VERSIONED) {
      const live = (await fetch(url, { signal: AbortSignal.timeout(30_000) })).headers.get("x-desk-version");
      const state = (await gh(`repos/ourostack/desk/compare/${due}...${live}`, "--jq", ".status")).trim();
      if (!["ahead", "identical"].includes(state)) return `${url} runs ${live}, more than a day behind main; run hosted/cloudflare/deploy.sh`;
    }
  } catch (error) {
    return `what is live could not be compared with main: ${error.message}`;
  }
}

const check = async () => {
  // Names this run, so the desk stops for the last one to finish, and leaves its room to the desks people use.
  const route = { "x-desk-check": randomUUID() };
  const { origin } = new URL(JSON.parse(readFileSync(SIGN_IN, "utf8")).url);
  await save(route).finally(() => fetch(`${origin}/healthz`, { method: "DELETE", headers: route, signal: AbortSignal.timeout(30_000) }).catch(() => {}));
  if (args.includes("--real")) await readReal();
};

const began = Date.now();
try {
  await check().catch(async (error) => {
    if (error.busy) throw error;
    console.error(`failed once, trying again: ${error.message}`);
    await check();
  });
  if (args.includes("--watch")) writeFileSync(join(homedir(), ".ouro", "hosted-desk-check.last-good"), `${new Date().toISOString()}\n`);
  const works = `signed in, saved, and the save is on GitHub (${Math.round((Date.now() - began) / 1000)} s)`;
  const late = args.includes("--watch") ? await behind() : undefined;
  console.log(oneLine(late ? `BEHIND hosted Desk ${works}, but ${late}` : `OK hosted Desk ${works}`));
} catch (error) {
  if (error.busy) {
    const code = "no-room";
    console.log(oneLine(`BUSY ${code}: ${error.message}`));
    process.exitCode = 75;
  } else {
    const code = "desk-not-working";
    console.log(oneLine(`DOWN ${code}: ${error.message}`));
    process.exitCode = 1;
  }
}
