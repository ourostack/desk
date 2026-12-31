// Can someone new sign up to Desk by email right now? It goes the way a newcomer goes, in a real browser, and stops before an account is made.
//
//   node sign-up-check.mjs          one look, which prints one line: OK (exit 0), DOWN (1) or UNREAD (78, this computer couldn't tell)
//   node sign-up-check.mjs again    after a look said an account was made: lets the next look enter its code again
//
// README.md, "The sign-up check", says what it needs and what each line means. It works on what wrangler.jsonc names, unless SERVICE, TENANT and CLIENT name others.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const MINUTE = 60_000;
const vars = Object.fromEntries([...readFileSync(new URL("wrangler.jsonc", import.meta.url), "utf8").matchAll(/"(ENTRA_TENANT|ENTRA_CLIENT|PUBLIC_URL)": "([^"]+)"/g)].map(([, name, value]) => [name, value]));
const { TENANT = vars.ENTRA_TENANT, CLIENT = vars.ENTRA_CLIENT, SERVICE = vars.PUBLIC_URL, GRAPH = "https://graph.microsoft.com", CHROME, FOLDER = join(homedir(), ".ouro/sign-up-check") } = process.env;
// How long a code may take to arrive, and a whole look. Shorter only in the tests.
// A code once took 17 minutes, and each works for 30.
const MAIL_WAIT = Number(process.env.MAIL_WAIT ?? 20 * MINUTE);
const LOOK = Number(process.env.LOOK_WAIT ?? 30 * MINUTE);
const STATE = join(FOLDER, "state.json");
const LOCK = join(FOLDER, "lock");
const README = 'See "The sign-up check" in hosted/open/README.md.';
const run = promisify(execFile);

// `failed` is a newcomer's trouble, and `sure` one that a second try can't change. Anything else that goes wrong is this computer's, so it's UNREAD.
const failed = (code, sentence, sure = false) => Object.assign(new Error(sentence), { code, failed: true, sure });
const unread = (code, sentence) => Object.assign(new Error(sentence), { code });

mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
const state = (() => {
  try {
    return JSON.parse(readFileSync(STATE, "utf8"));
  } catch {
    return {};
  }
})();
function keep() {
  writeFileSync(`${STATE}.new`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${STATE}.new`, STATE);
}

// `address` is the check's own, `letters` a command that prints the mailbox's letters since the time it's given, and `az` how to run az when it's on another computer.
function settings() {
  try {
    const { address, letters, az = "az" } = JSON.parse(readFileSync(join(FOLDER, "settings.json"), "utf8"));
    if (letters && /^[^@\s]+@[^@\s]+$/.test(address)) return { address, letters, az };
  } catch {}
  throw unread("no-settings", `${join(FOLDER, "settings.json")} needs "address" and "letters". ${README}`);
}
const shell = async (command, ...args) => (await run("/bin/sh", ["-c", `${command} "$@"`, "sh", ...args], { timeout: MINUTE, maxBuffer: 1 << 25 })).stdout;

/** Whether Microsoft asks Desk about each newcomer to this app: "on", "off", or "half" when only part of that is set up. */
async function question({ az }) {
  let token;
  try {
    token = (await shell(az, "account", "get-access-token", "--tenant", TENANT, "--resource-type", "ms-graph", "--query", "accessToken", "-o", "tsv")).trim();
  } catch {
    throw unread("settings-not-read", `${az} gave no access to the tenant. If it isn't signed in, run there: az login --tenant ${TENANT} --allow-no-subscriptions`);
  }
  const read = async (what) => {
    const response = await fetch(`${GRAPH}/beta/identity/${what}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!response?.ok) throw unread("settings-not-read", `Microsoft didn't show the sign-in settings (${response?.status ?? "no answer"}).`);
    return (await response.json()).value;
  };
  const extensions = await read("customAuthenticationExtensions");
  const listeners = (await read("authenticationEventListeners")).filter((one) => /onAttributeCollectionStart/i.test(one["@odata.type"]) && one.conditions?.applications?.includeApplications?.some(({ appId }) => appId === CLIENT));
  const ours = extensions.filter(({ endpointConfiguration }) => endpointConfiguration?.targetUrl === `${SERVICE}/newcomer`);
  const which = [...ours, ...listeners].map(({ id }) => id).sort().join(" ");
  if (!ours.length && !listeners.length) return { is: "off", which };
  const joined = listeners.length > 0 && listeners.every(({ handler }) => ours.some(({ id }) => id === handler?.customExtension?.id));
  return { is: joined ? "on" : "half", which };
}

// `newcomers.mjs` takes a moment between its two changes, so half of them is looked at again.
async function settled(use) {
  let now = await question(use);
  if (now.is === "half") {
    await wait(Number(process.env.HALF_WAIT ?? MINUTE));
    now = await question(use);
  }
  if (now.is === "half") throw failed("question-half-set-up", "Microsoft has only part of the setup for asking Desk about newcomers, so their sign-up can fail after the code. Run `node newcomers.mjs off`, then this again.");
  if (state.question?.which !== now.which) state.question = { which: now.which, since: Date.now() };
  keep();
  return now;
}

async function lettersSince(at, { letters }) {
  try {
    return JSON.parse(await shell(letters, new Date(at).toISOString()));
  } catch (error) {
    throw unread("mail-not-read", `The check's mailbox couldn't be read: ${say(String(error.stderr || error.message))}`);
  }
}

// Microsoft's letter names the code twice, so this takes the number right after "code" and never one from a link.
async function codeFrom(use, asked) {
  // The mailbox's clock isn't this computer's.
  const since = asked - MINUTE;
  for (const end = asked + MAIL_WAIT; ; await wait(5_000)) {
    const letter = (await lettersSince(since, use)).find(({ subject, receivedAt }) => /account verification code/i.test(subject) && Date.parse(receivedAt) > (state.letter ?? 0));
    if (letter) {
      const text = letter.text.replace(/<style.*?<\/style>/gis, "").replace(/<[^>]+>/g, " ");
      const code = /code[^0-9]{0,60}?(?<![\d#])(\d{6,8})(?!\d)/i.exec(text)?.[1];
      if (!code) throw unread("letter-not-known", `Microsoft's letter came, and the check found no code in it. ${README}`);
      state.letter = Date.parse(letter.receivedAt);
      return code;
    }
    if (Date.now() > end) throw failed("no-code", `Microsoft said it sent a code, and none arrived in ${Math.round(MAIL_WAIT / MINUTE)} minutes.`, true);
  }
}

const LIMITED = /too many (requests|attempts|codes|times)|too many times|AADSTS(50196|90055)\b/i;
const BROKEN = /AADSTS\d+|something went wrong|unable to (complete|process)|an error (has )?occurred|we couldn.t sign you in|sorry, but we.re having trouble/i;
const say = (text) => text.replace(/\s+/g, " ").trim().slice(0, 160);

// What the page in front of us says about the sign-up, or null while it's still on its way.
function verdict(text) {
  if (/Desk's sign-up check got through/.test(text)) return { through: true };
  if (/Desk's sign-up check met a full day/.test(text)) throw failed("full-today", "Today's places are gone, so newcomers are told to come back tomorrow. Look at how many signed up today and whether they're people.", true);
  if (/can't take new people right now/i.test(text)) throw failed("desk-refuses-newcomers", "Desk's own answer to Microsoft failed, so newcomers read \"Desk can't take new people right now\". Look at the Worker's log and its database.");
  if (/code (didn.t work|has expired|is incorrect)|(incorrect|expired|wrong) code/i.test(text)) throw failed("code-refused", `Microsoft refused the code it had just sent: "${say(text)}".`);
  if (LIMITED.test(text)) throw unread("check-limited", "Microsoft is limiting this check. The next look tries again.");
  if (BROKEN.test(text)) throw failed("microsoft-error", `Microsoft's sign-up page shows an error${/AADSTS\d+/.exec(text) ? ` (${/AADSTS\d+/.exec(text)[0]})` : ""}: "${say(text)}". If it comes after the code, run \`node newcomers.mjs off\` once Slugger agrees.`);
  return null;
}

let browser;
async function open() {
  const { chromium } = await import("playwright-core").catch(() => {
    throw unread("no-browser", "playwright-core isn't installed beside this script. Run: npm install playwright-core");
  });
  browser ??= await chromium.launch(CHROME ? { executablePath: CHROME } : { channel: "chrome" }).catch(() => {
    throw unread("no-browser", "Google Chrome didn't start on this computer.");
  });
  return browser.newContext();
}

/** One newcomer. Answers how far they got. */
async function attempt(use, first) {
  const { address } = use;
  const ask = (path) => fetch(`${SERVICE}${path}`, { redirect: "manual", signal: AbortSignal.timeout(30_000) }).catch(() => { throw unread("desk-not-reached", `${SERVICE} couldn't be reached from here. The outage check says whether it's down.`); });
  const knows = await ask(`/newcomer?check=${createHash("sha256").update(address.toLowerCase()).digest("hex")}`);
  if (knows.status >= 500) throw failed("desk-error", `Desk answered ${knows.status} to the check's first question.`);
  // Only matters once Microsoft asks Desk: until then the check stops before the code that makes an account.
  const mustKnow = ({ is }) => {
    if (is === "on" && knows.status !== 204) throw unread("check-not-known", `Desk doesn't know this check, so its code would count as a newcomer's. Deploy hosted/open, and give the Worker the address in ${join(FOLDER, "settings.json")} as CHECK_ADDRESS.`);
  };
  mustKnow(first);
  // Asked for by a program, the account page sends it to Desk's own sign-in address and counts nobody. A newcomer from an app gets the same address with "create".
  const front = await ask("/account");
  const to = front.headers.get("location");
  if (front.status >= 500) throw failed("desk-error", `Desk can't send people to sign in: it answered ${front.status}.`);
  if (!to) throw unread("no-sign-in-address", `Desk answered ${front.status} where it should send people to sign in. ${README}`);
  const start = new URL(to);
  start.searchParams.set("prompt", "create");
  const back = start.searchParams.get("redirect_uri");

  // Before a code is spent, because without the mailbox there is nothing to learn.
  await lettersSince(Date.now(), use);
  const context = await open();
  try {
    const page = await context.newPage();
    // Desk never sees what comes back, so it can't count it or make a desk. Chrome does the stopping, because Playwright's own routes don't see where a redirect goes.
    let landed = null;
    const chrome = await context.newCDPSession(page);
    chrome.on("Fetch.requestPaused", ({ requestId, request }) => {
      landed = new URL(request.url);
      chrome.send("Fetch.fulfillRequest", { requestId, responseCode: 200 }).catch(() => {});
    });
    await chrome.send("Fetch.enable", { patterns: [{ urlPattern: `${back}*` }] });
    await page.goto(start.href, { timeout: MINUTE }).catch(() => { throw unread("page-not-opened", "Microsoft's sign-up page didn't open in the browser here."); });
    const text = () => page.locator("body").innerText({ timeout: 10_000 }).catch(() => "");
    // Reads the page until `done` answers something. Microsoft's pages change under us, so it goes by what they say.
    const until = async (done, long) => {
      for (const end = Date.now() + long; ; await wait(1_000)) {
        if (landed) return landed;
        const now = await text();
        const said = verdict(now) ?? (await done(now));
        if (said) return said;
        if (Date.now() > end) throw unread("page-not-known", `Microsoft's page isn't one this check knows: "${say(now)}". Open ${SERVICE} yourself and sign up. ${README}`);
      }
    };
    const arrived = (said) => {
      if (said !== landed || !landed) return;
      if (landed.searchParams.has("error")) throw failed("microsoft-error", `Microsoft sent the newcomer back with an error: "${say(landed.searchParams.get("error_description") ?? landed.searchParams.get("error"))}".`);
      throw Object.assign(new Error("landed"), { landed: true, address });
    };
    const field = page.locator("input[type=email]:visible,input[name=username]:visible,input[name=loginfmt]:visible").first();
    arrived(await until(() => field.isVisible(), 90_000));
    await field.fill(address);
    const asked = Date.now();
    await page.keyboard.press("Enter");
    let presses = 0;
    const next = page.getByRole("button", { name: /^Next$/ }).first();
    arrived(await until(async (now) => {
      if (/enter (the )?code/i.test(now)) return true;
      presses += 1;
      if (presses % 10 === 0 && (await next.isVisible().catch(() => false))) await next.click({ timeout: 5_000 }).catch(() => {});
      return false;
    }, 90_000));
    const code = await codeFrom(use, asked);
    const now = await settled(use);
    if (now.is === "off" || state.landed) return { stopped: true };
    mustKnow(now);
    await page.locator("input:visible").first().fill(code);
    await page.keyboard.press("Enter");
    const said = await until(() => null, 90_000);
    arrived(said);
    return said;
  } catch (error) {
    if (error.failed || error.landed || error.code) throw error;
    throw unread("browser-trouble", `The browser here stopped: ${say(error.message)}.`);
  } finally {
    await context.close().catch(() => {});
  }
}

const clock = (at) => new Date(at).toISOString().slice(11, 16);
const RECENT = 100 * MINUTE;
const PAUSE = Number(process.env.PAUSE ?? 20 * MINUTE);
let finished = false;
async function finish(word, code, sentence) {
  if (finished) return;
  finished = true;
  keep();
  await Promise.race([browser?.close(), wait(5_000)]).catch(() => {});
  if (Number(readLock()) === process.pid) rmSync(LOCK, { force: true });
  process.stdout.write(`${word} ${code ? `${code}: ` : ""}${sentence}`.replace(/\s+/g, " ") + "\n", () => process.exit({ OK: 0, DOWN: 1 }[word] ?? 78));
}
function readLock() {
  try {
    return readFileSync(LOCK, "utf8");
  } catch {
    return "";
  }
}
function alive(id) {
  try {
    return Boolean(id) && (process.kill(id, 0), true);
  } catch {
    return false;
  }
}

// Failures this look has seen, so that a later UNREAD can't hide one.
const seen = [];
const down = (error) => {
  state.down = { at: Date.now(), since: state.down?.since ?? Date.now(), code: error.code, sentence: error.message };
  return finish("DOWN", error.code, error.message);
};
const earlier = () => (state.failures ?? []).filter((at) => Date.now() - at < RECENT);
function note(error) {
  seen.push(error);
  state.failures = [...earlier(), Date.now()];
  keep();
}
const cannotTell = (error) => {
  if (seen.length && earlier().length > 1) return down(seen[0]);
  return finish("UNREAD", error.code ?? "not-checked", `${error.message}${seen.length ? ` Before that, one try failed: ${seen[0].message}` : ""}`);
};

async function look() {
  if (state.landed && Date.now() > (state.landed.until ?? Infinity)) delete state.landed;
  // A long outage doesn't need a new sign-up every minute. Its line stands until the next real look.
  if (state.down && Date.now() - state.down.at < PAUSE) return finish("DOWN", state.down.code, `${state.down.sentence} (seen at ${clock(state.down.at)} UTC, since ${clock(state.down.since)}; looked at again after ${clock(state.down.at + PAUSE)})`);
  if (state.landed && !state.landed.until) return finish("DOWN", "account-made", state.landed.sentence);
  const use = settings();
  const began = Date.now();
  const first = await settled(use);
  const wanted = state.down ? 2 : 1;
  let passed = 0;
  let last;
  while (passed < wanted) {
    try {
      last = await attempt(use, first);
      passed += 1;
    } catch (error) {
      if (error.landed) return landed(use, error);
      if (!error.failed) throw error;
      note(error);
      if (error.sure || seen.length > 1 || state.down || earlier().length > 1) return down(error);
    }
  }
  delete state.down;
  if (!seen.length && wanted > 1) state.failures = [];
  const took = `(${((Date.now() - began) / 1000).toFixed(0)} s)`;
  const once = seen.length ? ` One try failed first: ${seen[0].message}` : "";
  if (last.stopped) return finish("OK", "", `it only got as far as the emailed code; nothing after it was tried ${took}.${once}`);
  return finish("OK", "", `someone new can sign up by email: Microsoft took the code and Desk has room for them. Nothing was made ${took}.${once}`);
}

// The code was taken and nobody asked Desk. That made an account, so no later look does it again until a person has looked.
async function landed(use, { address }) {
  const before = state.question;
  const now = await question(use).catch(() => null);
  const young = Date.now() - before.since < 10 * MINUTE;
  if (young || now?.which !== before.which) {
    state.landed = { until: Date.now() + 10 * MINUTE };
    return finish("UNREAD", "question-just-changed", `Microsoft's question was turned on or off minutes ago, and this look made an account for ${address}. The next looks tell more. ${README}`);
  }
  const sentence = `Microsoft took the code and made an account for ${address} without asking Desk, though it is set up to ask, so the daily limit isn't working. Newcomers can still get in. ${README} When it's settled, run: node sign-up-check.mjs again`;
  state.landed = { sentence };
  return finish("DOWN", "account-made", sentence);
}

if (process.argv[2] === "again") {
  delete state.landed;
  delete state.down;
  keep();
  console.log("The next look goes all the way again.");
} else if (process.argv[2]) {
  console.log("Say nothing for a look, or again.");
  process.exitCode = 2;
} else if (alive(Number(readLock()))) {
  console.log("UNREAD already-looking: another look is still running.");
  process.exitCode = 78;
} else {
  writeFileSync(LOCK, String(process.pid));
  setTimeout(() => cannotTell(unread("too-slow", `The look took over ${Math.round(LOOK / MINUTE)} minutes on this computer.`)), LOOK).unref();
  await look().catch((error) => (error.failed ? down(error) : cannotTell(error)));
}
