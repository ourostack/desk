#!/usr/bin/env node
// Uses hosted Desk the way a person's agent does, and says whether it works: signs in, opens several connections to a made-up desk
// (make-check-desk.mjs) at once, as Claude does, uses each, saves, asks 24 things at once, and finds the save on GitHub's main; then does the same in a made-up Crew, by private link. A container that has been asleep starts for each, and
// someone else pushes to the first desk meanwhile. deploy.sh runs it on each new version, and the outage watch every hour.
//
//   node hosted/infra/save-check.mjs [--real] [--watch] [--version <commit>]
//
// --version is the commit that has to answer; without it, whatever is live. --real also opens the desk people use and reads one card there,
// writing nothing. --watch also keeps the time of the last good run in ~/.ouro/hosted-desk-check.last-good, and compares what is live with main
// a day ago. It prints one line: OK, BEHIND (it works, but is due a deploy) or DOWN (exit 1). Two more say nothing about whether it works: BUSY
// (exit 75) when the desks people use need the room (with --watch, when any of them is awake, unless the last good run is three hours old), and UNREAD (exit 78) when GitHub, or it and the desk both, do not answer this machine for 15 minutes, or this machine lacks one of two private files. Those are the
// sign-in, ~/.ouro/probe-hosted-check.json, made by `mcp-probe.mjs connect --name hosted-check`, which opens the real desk too, and the Crew's
// link, ~/.ouro/hosted-check-crew.json, {"url"}. GitHub is read with the token gh has. Nothing a desk holds is printed.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const DESK = "arimendelow/hosted-desk-check";
// The card each run saves to: in a Crew, a member's cards are under their own desk.
const CARD = `repos/${DESK}/contents/checks/save-check/task.md`;
const CREW_CARD = "repos/arimendelow/desk-rehearsal/contents/desks/sam/checks/save-check/task.md";
const VERSIONED = ["https://desk.ouro.bot/", "https://hooks.ouro.bot/healthz"];
// MCP clients give up on a call after 60 seconds. deploy.sh allows a version it put back more, since it only asks whether that one still saves.
const CALL_MS = Number(process.env.DESK_CHECK_CALL_MS ?? 60_000);
const SILENT_MS = Number(process.env.DESK_CHECK_SILENT_MS ?? 15 * 60_000);
// Claude gives up on Connect after about 12 seconds, unless more was allowed above, and opens this many connections at once when several chats use Desk.
const CONNECT_MS = process.env.DESK_CHECK_CALL_MS ? CALL_MS : 10_000;
// connected.mjs knows the check's own calls by this name.
const AGENT = "hosted-desk-check";
const CONNECTIONS = 8;
// What several chats ask at the same moment. The search of the archive waits for the whole desk to be indexed, and must not hold up the others.
const CARD_INPUT = { track: "checks", slug: "save-check" };
const MIX = [["desk_search", { query: "save" }], ["desk_context", CARD_INPUT], ["desk_search", { query: "save", scope: "all" }], ["desk_status", {}]];
const AT_ONCE = 24;
let slowestConnect = 0;
const SIGN_IN = join(homedir(), ".ouro", "probe-hosted-check.json");
const CREW_LINK = join(homedir(), ".ouro", "hosted-check-crew.json");
const LAST_GOOD = join(homedir(), ".ouro", "hosted-desk-check.last-good");
const args = process.argv.slice(2);
const overdue = Date.now() - (statSync(LAST_GOOD, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 3 * 3_600_000;
const ifQuiet = args.includes("--watch") && !overdue ? { "x-desk-check-if-quiet": "1" } : {};

const run = promisify(execFile);
const oneLine = (text) => text.replace(/\s+/g, " ").trim();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// GitHub not answering says nothing about hosted Desk, so it is asked again until it has been silent for SILENT_MS.
let token;
let silentSince;
async function github(path, body) {
  for (; ; await pause(5_000)) {
    try {
      token ??= (await run("gh", ["auth", "token"], { timeout: 180_000 })).stdout.trim();
      const answer = await fetch(`https://api.github.com/${path}`, {
        ...(body && { method: "PUT", body: JSON.stringify(body) }),
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": AGENT },
        signal: AbortSignal.timeout(30_000),
      });
      const text = await answer.text();
      // gh replaces its token every few hours, and the one before stops working.
      if (answer.status === 401) token = undefined;
      if ([401, 403, 408, 429].includes(answer.status) || answer.status >= 500) throw new Error(`HTTP ${answer.status}`);
      silentSince = undefined;
      if (!answer.ok) throw Object.assign(new Error(`GitHub answered HTTP ${answer.status}`), { answered: true });
      return JSON.parse(text);
    } catch (error) {
      if (error.answered) throw error;
      silentSince ??= Date.now();
      if (Date.now() - silentSince > SILENT_MS) throw Object.assign(new Error(`GitHub did not answer this machine: ${error.cause?.code ?? error.message}`), { silent: true });
      console.error(`GitHub did not answer (${error.cause?.code ?? error.message}), asking again`);
    }
  }
}
const step = (name, work) => work.catch((error) => {
  throw Object.assign(new Error(`${name}: ${error.message}`), { busy: error.busy, silent: error.silent, unreached: error.unreached });
});
// One call to the desk, answered within `withinMs`. Cloudflare answers for a desk that fails, so a connection that can't be made, or that drops
// before any answer, is this machine's, and the call is made again for SILENT_MS, unless `once`. An answer that breaks off can be a desk that
// died, so that is asked again only once.
async function ask(url, withinMs, { once, ...options }) {
  let brokeOff = false;
  for (const since = Date.now(); ; await pause(5_000)) {
    let answer;
    try {
      answer = await fetch(url, { ...options, headers: { "user-agent": AGENT, ...options.headers }, signal: AbortSignal.timeout(withinMs) });
    } catch (error) {
      if (once || !(error instanceof TypeError)) throw error;
      const reason = error.cause?.code ?? error.message;
      if (Date.now() - since > SILENT_MS) {
        const online = await fetch("https://api.github.com/", { headers: { "user-agent": AGENT }, signal: AbortSignal.timeout(30_000) }).then(() => true, () => false);
        throw Object.assign(new Error(`this machine could not connect to the desk (${reason})${online ? "" : ", nor to GitHub"}`), online ? { unreached: true } : { silent: true });
      }
      console.error(`no connection to the desk (${reason}), asking again`);
      continue;
    }
    if (answer.headers.get("x-desk-error-code") === "busy") throw Object.assign(new Error("the desks people use need the room"), { busy: true });
    try {
      return { ok: answer.ok, status: answer.status, headers: answer.headers, text: await answer.text() };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      const reason = error.cause?.code ?? error.message;
      if (once || brokeOff) throw new Error(`the desk's answer broke off (${reason})`);
      brokeOff = true;
      console.error(`the desk's answer broke off (${reason}), asking once more`);
    }
  }
}

// Waits until the container runs the version being checked: for minutes after a deploy Cloudflare still sends some requests to the one before. A
// container that doesn't start fails at once.
async function rightVersion(url, headers, quiet = ifQuiet) {
  const { origin } = new URL(url);
  for (const until = Date.now() + 600_000; ; await pause(5_000)) {
    const wanted = args[args.indexOf("--version") + 1 || args.length] ?? (await ask(origin, 30_000, {})).headers.get("x-desk-version");
    const answer = await ask(url, 120_000, { headers: { ...headers, ...quiet } });
    if (answer.status >= 500) throw new Error(`the container did not start: HTTP ${answer.status}`);
    const answered = answer.headers.get("x-desk-version");
    if (answered === wanted) return;
    if (Date.now() > until) throw new Error(`the container runs ${answered}, not ${wanted}`);
  }
}

// Signs in afresh and connects to the desk that `route` picks.
async function open(route, quiet) {
  const saved = secret(SIGN_IN);
  const { origin } = new URL(saved.url);
  await rightVersion(`${origin}/healthz`, route, quiet);
  const signedIn = await ask(`${origin}/token`, 120_000, {
    method: "POST",
    headers: route,
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: saved.clientInformation.client_id, refresh_token: saved.tokens.refresh_token, resource: saved.url }),
  });
  if (!signedIn.ok) throw new Error(`sign-in answered HTTP ${signedIn.status}`);
  const tokens = JSON.parse(signedIn.text);
  const temporary = `${SIGN_IN}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify({ ...saved, tokens: { ...saved.tokens, ...tokens } }), { mode: 0o600 });
  renameSync(temporary, SIGN_IN);

  return connect(saved.url, { ...route, authorization: `Bearer ${tokens.access_token}` });
}

// One of this machine's two private files. The reason leaves out what the file holds.
function secret(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw Object.assign(new Error(`${file} is missing or unreadable here (${error.code ?? "not JSON"})`), { unread: true });
  }
}

// Every connection at once, while the desk that just woke is still opening.
const connect = (url, route) => step(`connect ${CONNECTIONS} times at once`, Promise.all(Array.from({ length: CONNECTIONS }, () => connection(url, route))));

// One connection to `url`. Returns `call(tool, input)`, which resolves with the answer's text.
async function connection(url, route) {
  const headers = { ...route, "content-type": "application/json", accept: "application/json, text/event-stream" };
  let id = 0;
  const post = async (message, withinMs = CALL_MS) => {
    const answer = await ask(url, withinMs, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...message }) });
    const { text } = answer;
    if (!answer.ok) throw new Error(`${message.method} answered HTTP ${answer.status}`);
    if (message.id === undefined) return undefined;
    const { result, error } = JSON.parse(text.startsWith("{") ? text : text.split("\n").findLast((line) => line.startsWith("data: ")).slice(6));
    if (error) throw new Error(`${message.method} answered ${error.code}`);
    return result;
  };
  const pressed = Date.now();
  await post({ id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "hosted-desk-check", version: "1" } } }, CONNECT_MS);
  slowestConnect = Math.max(slowestConnect, Date.now() - pressed);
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
  const { sha } = await github(path).catch(() => ({}));
  await github(path, { message: "Someone else saves", content: Buffer.from(id).toString("base64"), ...(sha && { sha }) });
}

async function save(card, opening) {
  const id = randomUUID();
  const busy = card === CARD ? pushMeanwhile(id).catch(() => {}) : undefined;
  const [call, ...others] = await opening;
  // At most 50 sections for each machine, so the card stays small, and two runs at once rarely write over each other.
  const heading = `${hostname()} ${process.pid % 50}`;
  await Promise.all([
    step("save", call("task_update", { ...CARD_INPUT, replace_section: { heading, markdown: id } })),
    ...others.map((other) => step("search from another connection", other("desk_search", { query: "save" }))),
  ]);
  const calls = [call, ...others];
  await Promise.all(Array.from({ length: AT_ONCE }, (_, i) => step(`${AT_ONCE} calls at once`, calls[i % calls.length](...MIX[i % MIX.length]))));
  await busy;
  // Only time in which GitHub answers counts towards the 90 s.
  for (let until = Date.now() + 90_000; ; await pause(3_000)) {
    const asked = Date.now();
    if (Buffer.from((await step("read GitHub", github(`${card}?ref=main`))).content, "base64").includes(id)) break;
    until += Date.now() - asked;
    if (Date.now() > until) throw new Error("save: it said it saved, but the save did not reach GitHub's main within 90 s");
  }
  if (!(await step("read back", call("desk_context", CARD_INPUT))).includes(id)) throw new Error("read back: the desk doesn't show its own save");
}

async function readReal() {
  // desk_status answers before the desk has opened, without its tasks; so GitHub names the card, and reading it waits.
  const track = "desk-plugin";
  const slug = (await step("the real desk, list its cards", github(`repos/arimendelow/desk/contents/${track}`))).find(({ type, name }) => type === "dir" && /^[a-z]/.test(name)).name;
  const [call] = await step("the real desk, sign in", open({}, {}));
  // Once it has moved to the Worker without containers, it has that one's tools (../cloudflare/sign-in.js).
  await step("the real desk, read a card", call("desk_context", { track, slug }).catch((error) => {
    if (error.silent || error.unreached) throw error;
    return call("desk_search", { note: `${track}/${slug}/task.md` });
  }));
}

// Why what is live isn't main of a day ago, or undefined when it is.
async function behind() {
  const dayAgo = new Date(Date.now() - 24 * 3_600_000).toISOString();
  try {
    const due = (await github(`repos/ourostack/desk/commits?sha=main&per_page=1&until=${dayAgo}`))[0].sha;
    for (const url of VERSIONED) {
      const live = (await fetch(url, { signal: AbortSignal.timeout(30_000) })).headers.get("x-desk-version");
      const state = (await github(`repos/ourostack/desk/compare/${due}...${live}`)).status;
      if (!["ahead", "identical"].includes(state)) return `${url} runs ${live}, more than a day behind main; run hosted/cloudflare/deploy.sh`;
    }
  } catch (error) {
    return `what is live could not be compared with main: ${error.message}`;
  }
}

const check = async () => {
  // Names this run, so each made-up desk stops for the last one to finish, and leaves its room to the desks people use.
  const route = { "x-desk-check": randomUUID() };
  const finished = async (url, once) => {
    const answer = await ask(url, 30_000, { method: "DELETE", headers: route, once });
    if (answer.status !== 204) throw new Error(`the made-up desk keeps its container: HTTP ${answer.status} when told the check has finished`);
  };
  const using = async (url, work) => {
    await work.catch(async (error) => {
      // A desk people use that needs the room can cut an answer short; only the next call hears that it was busy. After SILENT_MS without a
      // connection there is nobody to ask, and deploy.sh is waiting to go back.
      const reason = error.busy || error.silent || error.unreached ? error : await ask(url, 10_000, { headers: { ...route, ...ifQuiet }, once: true }).then(() => error, (next) => (next.busy ? next : error));
      await finished(url, true).catch(() => {});
      throw reason;
    });
    await finished(url);
  };
  const [desk, crew] = [SIGN_IN, CREW_LINK].map((file) => secret(file).url);
  await using(desk, save(CARD, step("sign in", open(route))));
  // Cloudflare takes some ten seconds to have the place back, so the check never holds both.
  await pause(15_000);
  await step("the made-up Crew", using(crew, save(CREW_CARD, rightVersion(crew, route).then(() => connect(crew, route)))));
  if (args.includes("--real")) await readReal();
};

const began = Date.now();
try {
  await check().catch(async (error) => {
    if (error.busy || error.unread || error.silent || error.unreached) throw error;
    console.error(`failed once, trying again: ${error.message}`);
    await check();
  });
  if (args.includes("--watch")) writeFileSync(LAST_GOOD, `${new Date().toISOString()}\n`);
  const works = `signed in, saved, and the save is on GitHub (${Math.round((Date.now() - began) / 1000)} s; the slowest of ${CONNECTIONS} connections at once took ${(slowestConnect / 1000).toFixed(1)} s)`;
  const late = args.includes("--watch") ? await behind() : undefined;
  console.log(oneLine(late ? `BEHIND hosted Desk ${works}, but ${late}` : `OK hosted Desk ${works}`));
} catch (error) {
  if (error.busy) {
    const code = "no-room";
    console.log(oneLine(`BUSY ${code}: ${error.message}`));
    process.exitCode = 75;
  } else if (error.silent) {
    const code = "github-silent";
    console.log(oneLine(`UNREAD ${code}: ${error.message}`));
    process.exitCode = 78;
  } else if (error.unread) {
    const code = "no-private-file";
    console.log(oneLine(`UNREAD ${code}: ${error.message}`));
    process.exitCode = 78;
  } else {
    const code = "desk-not-working";
    console.log(oneLine(`DOWN ${code}: ${error.message}`));
    process.exitCode = 1;
  }
}
// A request to GitHub that is still being asked again must not hold up the answer.
process.exit();
