// Can someone new sign up to Desk by email right now? It goes the way a newcomer goes, in a real browser, and stops before an account is made.
//
//   node sign-up-check.mjs          one look, which prints one line: OK (exit 0), DOWN (1) or UNREAD (78, this computer couldn't tell)
//   node sign-up-check.mjs again    after a look said an account was made: lets the next look enter its code again
//
// README.md, "The sign-up check", says what it needs and what each line means. It works on what wrangler.jsonc names, unless SERVICE, TENANT and CLIENT name others.
import { execFile, execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const say = (text) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
// A crash would exit with 1, which says DOWN.
process.on("uncaughtException", (error) => {
  process.stdout.write(`UNREAD not-checked: this check stopped: ${say(error.message)}\n`, () => process.exit(78));
});
// Node gives an address 250 ms to connect, and a slow connection then looks like a service that is down.
setDefaultAutoSelectFamilyAttemptTimeout(5_000);

const MINUTE = 60_000;
const vars = Object.fromEntries([...readFileSync(new URL("wrangler.jsonc", import.meta.url), "utf8").matchAll(/"(ENTRA_TENANT|ENTRA_CLIENT|PUBLIC_URL)": "([^"]+)"/g)].map(([, name, value]) => [name, value]));
const { TENANT = vars.ENTRA_TENANT, CLIENT = vars.ENTRA_CLIENT, SERVICE = vars.PUBLIC_URL, GRAPH = "https://graph.microsoft.com", CHROME, FOLDER = join(homedir(), ".ouro/sign-up-check") } = process.env;
// How long a code may take to arrive, a page to say something, and a whole look. Shorter only in the tests.
// A code once took 17 minutes, and each works for 30. A look right after a failed one needs two.
const MAIL_WAIT = Number(process.env.MAIL_WAIT ?? 20 * MINUTE);
const PAGE_WAIT = Number(process.env.PAGE_WAIT ?? 5 * MINUTE);
const LOOK = Number(process.env.LOOK_WAIT ?? 50 * MINUTE);
// Time jumps when this computer sleeps, and a code runs out meanwhile, so a look that slept through some of its wait blames nobody.
const NAP = Number(process.env.NAP ?? 2 * MINUTE);
let awake = Date.now(), slept = false;
const napped = () => {
  slept ||= Date.now() - awake > NAP;
  awake = Date.now();
  return slept;
};
setInterval(napped, NAP / 10).unref();
const STATE = join(FOLDER, "state.json");
const LOCK = join(FOLDER, "lock");
const README = 'See "The sign-up check" in hosted/open/README.md.';
const run = promisify(execFile);

// `failed` is a newcomer's trouble. Anything else that goes wrong is this computer's, so it's UNREAD.
const failed = (code, sentence) => Object.assign(new Error(sentence), { code, failed: true });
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

// `address` is the check's own and `key` a secret it shares with Desk, `letters` a command that prints the mailbox's letters since the time it's given, and `az` how to run az when it's on another computer.
function settings() {
  try {
    const { address, letters, key = "", az = "az" } = JSON.parse(readFileSync(join(FOLDER, "settings.json"), "utf8"));
    if (letters && /^[^@\s]+@[^@\s]+$/.test(address)) return { address, letters, key, az };
  } catch {}
  throw unread("no-settings", `${join(FOLDER, "settings.json")} needs "address" and "letters". ${README}`);
}
const shell = async (command, ...args) => (await run("/bin/sh", ["-c", `${command} "$@"`, "sh", ...args], { timeout: MINUTE, maxBuffer: 1 << 25 })).stdout;

// What a plain request gets, wherever the address leads: null when no whole answer comes.
const fetched = (url) => fetch(url, { signal: AbortSignal.timeout(Math.min(MINUTE, PAGE_WAIT)) }).then(async (answer) => ({ ok: answer.ok, text: await answer.text() })).catch(() => null);
// Desk and Microsoft can be down apart, so either one's answer will do, whatever it says.
const online = () => Promise.any([GRAPH, SERVICE].map((url) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) }))).then(() => true, () => false);

/** Whether Microsoft asks Desk about each newcomer to this app: "on", "off", or "half" when only part of that is set up. */
async function question({ az }) {
  let token;
  try {
    token = (await shell(az, "account", "get-access-token", "--tenant", TENANT, "--resource-type", "ms-graph", "--query", "accessToken", "-o", "tsv")).trim();
  } catch {
    throw unread("settings-not-read", `az gave no access to the tenant. If it isn't signed in, run where it is: az login --tenant ${TENANT} --allow-no-subscriptions`);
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
  let said;
  try {
    said = await shell(letters, new Date(at).toISOString());
  } catch (error) {
    // Never the command or what it printed, because they can hold a key or a letter.
    throw unread("mail-not-read", `The "letters" command in ${join(FOLDER, "settings.json")} failed (${error.killed ? "it took over a minute" : `exit ${error.code}`}). Run it by hand to see why.`);
  }
  try {
    const list = JSON.parse(said);
    if (Array.isArray(list)) return list;
  } catch {}
  throw unread("mail-not-read", `The "letters" command in ${join(FOLDER, "settings.json")} didn't print a list of letters.`);
}

// Waits for a letter from Microsoft that came after the last one read. It names the code twice, so this takes the number right after "code" and never one from a link.
async function codeFrom(use, asked, most) {
  // The mailbox's clock isn't this computer's.
  const since = asked - 5 * MINUTE;
  let blind = null;
  for (const end = asked + most; ; await wait(Math.min(5_000, MAIL_WAIT / 20))) {
    const list = await lettersSince(since, use).then((found) => ((blind = null), found), (error) => {
      blind ??= { error, from: Date.now() };
      return [];
    });
    const letter = list.find(({ sender, subject, receivedAt }) => (/microsoft/i.test(sender) || /account verification code/i.test(subject)) && Date.parse(receivedAt) > (state.letter ?? 0));
    if (letter) {
      state.letter = Date.parse(letter.receivedAt);
      const text = letter.text.replace(/<style.*?<\/style>/gis, "").replace(/<[^>]+>/g, " ").replace(/https?:\/\/\S+/gi, " ");
      const code = /code[^0-9]{0,60}?(?<![\d#])(\d{6,8})(?!\d)/i.exec(text)?.[1];
      if (!code) throw unread("letter-not-known", `Microsoft's letter came, and the check found no code in it. ${README}`);
      return code;
    }
    if (blind && Date.now() - blind.from > MAIL_WAIT / (Date.now() > end ? 10 : 4)) throw blind.error;
    if (Date.now() > end) throw failed("no-code", `Microsoft said it sent a code, and none arrived in ${Math.round(most / MINUTE)} minutes.`);
  }
}

// Only what Microsoft says of this address or this browser. A limit on everyone stops newcomers too.
const LIMITED = /too many (attempts|codes|times)|AADSTS50196\b/i;
const BROKEN = /too many requests|service (is )?(temporarily )?unavailable|AADSTS\d+|something went wrong|unable to (complete|process)|an error (has )?occurred|we couldn.t sign you in|sorry, but we.re having trouble/i;

// What the page in front of us says about the sign-up, or null while it's still on its way.
function verdict(text) {
  if (/Desk's sign-up check got through/.test(text)) return { through: true };
  if (/Desk's sign-up check met a full day/.test(text)) throw failed("full-today", "Today's places are gone, so newcomers are told to come back tomorrow. Look at how many signed up today and whether they're people.");
  if (/Desk's sign-up check met closed sign-ups/.test(text)) throw failed("sign-ups-closed", "Desk's SIGN_UPS setting lets only our own people make a desk.");
  if (/can't take new people right now/i.test(text)) throw failed("desk-refuses-newcomers", "Desk's own answer to Microsoft failed, so newcomers read \"Desk can't take new people right now\". Look at the Worker's log and its database.");
  if (/code (didn.t work|has expired|is incorrect)|(incorrect|expired|wrong) code/i.test(text)) throw failed("code-refused", `Microsoft refused the code it had just sent: "${say(text)}".`);
  if (LIMITED.test(text)) throw unread("check-limited", "Microsoft is limiting this check. The next look tries again.");
  if (BROKEN.test(text)) throw failed("microsoft-error", `Microsoft's sign-up page shows an error${/AADSTS\d+/.exec(text) ? ` (${/AADSTS\d+/.exec(text)[0]})` : ""}: "${say(text)}". If it comes after the code, run \`node newcomers.mjs off\` once Slugger agrees.`);
  return null;
}

let browser;
// Whether this look asked Microsoft for a code.
let askedCode = false;
async function open() {
  const { chromium } = await import("playwright-core").catch(() => {
    throw unread("no-browser", "playwright-core isn't installed beside this script. Run: npm install playwright-core");
  });
  browser ??= await chromium.launch(CHROME ? { executablePath: CHROME } : { channel: "chrome" }).catch(() => {
    throw unread("no-browser", "Google Chrome didn't start on this computer.");
  });
  return browser.newContext();
}

/** One newcomer. With `stop` it goes no further than the code. */
async function attempt(use, { stop: stopped, known }) {
  const { address } = use;
  let stop = stopped;
  const ask = async (path) => {
    for (let tries = 1; ; tries += 1) {
      const answer = await fetch(`${SERVICE}${path}`, { redirect: "manual", signal: AbortSignal.timeout(30_000) }).catch(() => null);
      if (answer) return answer;
      if (tries < 2) await wait(5_000);
      else if (await online()) throw failed("desk-not-reached", `${SERVICE}${path.split("?")[0]} didn't answer in two tries, and this computer is online.`);
      else throw unread("offline", "This computer is offline.");
    }
  };
  // Only matters once Microsoft asks Desk: until then the check stops before the code that makes an account.
  if (known.is === "on") {
    const knows = await ask(`/newcomer?check=${createHmac("sha256", use.key || "none").update(address.toLowerCase()).digest("hex")}`);
    if (knows.status >= 500) throw failed("desk-error", `Desk answered ${knows.status} to the check's first question.`);
    if (knows.status !== 204) stop = unread("check-not-known", `Desk doesn't know this check, so its code would count as a newcomer's. It got as far as the code. Deploy hosted/open, and give the Worker "address" and "key" from ${join(FOLDER, "settings.json")} as CHECK_ADDRESS and CHECK_KEY.`);
  }
  // Asked for by a program, the account page sends it to Desk's own sign-in address and counts nobody. A newcomer from an app gets the same address with "create".
  const front = await ask("/account");
  const to = front.headers.get("location");
  if (front.status >= 500) throw failed("desk-error", `Desk can't send people to sign in: it answered ${front.status}.`);
  if (!to) throw failed("desk-error", `Desk can't send people to sign in: it answered ${front.status} and named no address.`);
  const start = new URL(to);
  start.searchParams.set("prompt", "create");
  const back = start.searchParams.get("redirect_uri");

  // Before a code is spent, because without the mailbox there is nothing to learn.
  await lettersSince(Date.now(), use).catch(() => wait(5_000).then(() => lettersSince(Date.now(), use)));
  const context = await open();
  let entered = false;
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
    // What on this computer explains a page that gets nowhere: a browser that is gone or too slow for a page of our own, or no connection.
    const here = async () => {
      const works = async () => {
        const own = await context.newPage();
        await own.setContent("works");
        return (await own.locator("body").innerText()) === "works";
      };
      if (!(await Promise.race([works(), wait(10_000)]).catch(() => false))) return unread("browser-trouble", "The browser here has stopped or is too slow, so its page of Microsoft's says nothing.");
      if (!(await online())) return unread("offline", "This computer is offline.");
      return null;
    };
    const waitsFor = new Set();
    page.on("request", (one) => waitsFor.add(one)).on("requestfinished", (one) => waitsFor.delete(one)).on("requestfailed", (one) => waitsFor.delete(one));
    // A page still loading waits for Microsoft when a plain request gets no answer either, and otherwise for this computer.
    const hangs = async () => (await Promise.all([...waitsFor].map(async (one) => one.method() !== "GET" || !(await fetched(one.url()))))).includes(true);
    await page.goto(start.href, { timeout: PAGE_WAIT, waitUntil: "commit" }).catch(async () => {
      const trouble = await here();
      if (trouble) throw trouble;
      const plain = await fetched(start.href);
      if (plain?.ok && plain.text.trim()) throw unread("browser-trouble", "Microsoft's sign-up page answers this computer, and not its browser.");
      throw failed("microsoft-error", "Microsoft's sign-up page didn't open, and this computer is online.");
    });
    // Null when the browser can't read it.
    const text = () => page.locator("body").innerText({ timeout: 10_000 }).catch(() => null);
    const loaded = () => Promise.race([page.evaluate(() => document.readyState === "complete"), wait(10_000)]).catch(() => false);
    // Until then a page that says a code was refused can still mean the code before.
    let oldRefusal = 0;
    const read = (now) => {
      try {
        return verdict(now);
      } catch (error) {
        if (error.code === "code-refused" && Date.now() < oldRefusal) return null;
        throw error;
      }
    };
    // Reads the page until `done` answers something. Microsoft's pages change under us, so it goes by what they say.
    const until = async (done) => {
      for (const end = Date.now() + PAGE_WAIT; ; await wait(1_000)) {
        if (landed) return landed;
        const now = await text();
        const said = read(now ?? "") ?? (await done(now ?? ""));
        if (said) return said;
        if (Date.now() < end) continue;
        const trouble = await here();
        if (trouble) throw trouble;
        if (!(await loaded())) {
          if (await hangs()) throw failed("microsoft-error", `Microsoft's page was still loading after ${Math.round(PAGE_WAIT / MINUTE)} minutes, because its server left part of it unanswered.`);
          throw unread("browser-trouble", `The browser here couldn't finish loading Microsoft's page in ${Math.round(PAGE_WAIT / MINUTE)} minutes.`);
        }
        if (now === null) throw unread("browser-trouble", "The browser here lost Microsoft's page.");
        throw failed("stuck", `Sign-up got no further than this page of Microsoft's: "${say(now)}". Open ${SERVICE} yourself and sign up. If that works, Microsoft changed its page and this check has to learn it.`);
      }
    };
    const arrived = (said) => {
      if (said !== landed || !landed) return;
      if (landed.searchParams.has("error")) throw failed("microsoft-error", `Microsoft sent the newcomer back with an error: "${say(landed.searchParams.get("error_description") ?? landed.searchParams.get("error"))}".`);
      throw Object.assign(new Error("landed"), { landed: true, address });
    };
    const field = page.locator("input[type=email]:visible,input[name=username]:visible,input[name=loginfmt]:visible").first();
    arrived(await until(() => field.isVisible()));
    await field.fill(address);
    // A letter an earlier look gave up on can still come, and this look's own comes after it.
    const late = state.owed && Date.now() - state.owed < 2 * 60 * MINUTE ? state.owed : null;
    const asked = (state.owed = Date.now());
    askedCode = true;
    keep();
    // A code that takes longer isn't a failure yet, so the look that confirms one waits twice as long.
    const most = lately(state.down) ? MAIL_WAIT : MAIL_WAIT / 2;
    await page.keyboard.press("Enter");
    let presses = 0;
    const next = page.getByRole("button", { name: /^Next$/ }).first();
    arrived(await until(async (now) => {
      if (/enter (the )?code/i.test(now)) return true;
      presses += 1;
      if (presses % 10 === 0 && (await next.isVisible().catch(() => false))) await next.click({ timeout: 5_000 }).catch(() => {});
      return false;
    }));
    let code = await codeFrom(use, asked, most);
    // This one's own letter came. An earlier one can still be on its way.
    const got = () => (late ? (state.owed = late) : delete state.owed);
    if (stop) {
      got();
      return { stop };
    }
    // It can have changed during a long wait for the code.
    if ((await settled(use)).which !== known.which) return { stop: "Microsoft's setup just changed" };
    entered = true;
    for (let first = true; ; first = false) {
      await page.locator("input:visible").first().fill(code);
      await page.keyboard.press("Enter");
      if (!first) oldRefusal = Date.now() + PAGE_WAIT / 4;
      try {
        const said = await until(() => null);
        got();
        arrived(said);
        return said;
      } catch (error) {
        if (error.code !== "code-refused" || !late || !first) throw error;
        code = await codeFrom(use, asked, most).catch(() => { throw error; });
      }
    }
  } catch (error) {
    error.after = entered;
    if (error.failed || error.landed || error.code) throw error;
    throw unread("browser-trouble", `The browser here stopped: ${say(error.message)}.`);
  } finally {
    await context.close().catch(() => {});
  }
}

const clock = (at) => new Date(at).toISOString().slice(11, 16);
const RECENT = 100 * MINUTE;
const lately = (one) => Boolean(one) && Date.now() - one.at < RECENT;
const PAUSE = Number(process.env.PAUSE ?? 20 * MINUTE);
const SETTLES = 15 * MINUTE;
let finished = false;
async function finish(word, code, sentence) {
  if (finished) return;
  finished = true;
  try {
    keep();
  } catch (error) {
    if (word !== "DOWN") [word, code, sentence] = ["UNREAD", "not-kept", `The check couldn't write in ${FOLDER}: ${error.message}`];
  }
  await Promise.race([browser?.close(), wait(5_000)]).catch(() => {});
  if (readLock() === ME) rmSync(LOCK, { force: true });
  process.stdout.write(`${word} ${code ? `${code}: ` : ""}${sentence}`.replace(/\s+/g, " ") + "\n", () => process.exit({ OK: 0, DOWN: 1 }[word] ?? 78));
}
function readLock() {
  try {
    return readFileSync(LOCK, "utf8");
  } catch {
    return "";
  }
}
// With when it started, because another program can get the number of one that is gone.
const program = (id) => {
  try {
    return `${id} ${execFileSync("ps", ["-o", "lstart=", "-p", String(id)], { encoding: "utf8" }).trim()}`;
  } catch {
    return "";
  }
};
const ME = program(process.pid);
/** Takes the turn to look, unless another look is really running. */
async function myTurn() {
  const holds = readLock();
  if (holds && program(Number.parseInt(holds, 10)) === holds) return false;
  rmSync(LOCK, { force: true });
  try {
    writeFileSync(LOCK, ME, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  // Two that start together can both find an old lock, and then the last to write it has the turn.
  await wait(300);
  return readLock() === ME;
}

const down = (error) => {
  const before = lately(state.down) ? state.down : null;
  delete state.dim;
  state.down = { at: Date.now(), since: before?.since ?? Date.now(), seen: (before?.seen ?? 0) + 1, code: error.code, sentence: error.message, after: Boolean(error.after || state.down?.after) };
  return finish("DOWN", error.code, error.message);
};
// What a confirmed outage says while nothing new is known about it.
const stillDown = ({ code, sentence, at, since, tried = at }) => finish("DOWN", code, `${sentence} (seen at ${clock(at)} UTC, since ${clock(since)}; looked at again after ${clock(tried + PAUSE)})`);
const cannotTell = (error) => {
  const code = error.code ?? "not-checked";
  if (askedCode) state.dim = { at: Date.now(), times: (state.dim?.times ?? 0) + 1, code, sentence: error.message };
  return finish("UNREAD", code, error.message);
};

async function look() {
  if (state.landed) return finish(state.landed.word, "account-made", state.landed.sentence);
  // The outage watch tells after two looks. From then on its line stands for a while, because a long outage doesn't need a new sign-up every minute.
  if (state.down?.seen > 1 && Date.now() - (state.down.tried ?? state.down.at) < PAUSE) return stillDown(state.down);
  // Trouble here that lasts would ask Microsoft for a code every minute too.
  if (state.dim?.times > 2 && Date.now() - state.dim.at < PAUSE) return finish("UNREAD", state.dim.code, `${state.dim.sentence} (seen at ${clock(state.dim.at)} UTC; looked at again after ${clock(state.dim.at + PAUSE)})`);
  const use = settings();
  const began = Date.now();
  // Why it goes no further than the code: a sentence, or an error that leaves the rest unknown.
  let stop = null;
  const known = await settled(use).catch((error) => {
    if (error.failed) throw error;
    stop = error;
    return { is: "unknown" };
  });
  if (known.is === "off") stop = "nothing after it was tried";
  // Microsoft can take a while to follow a change, and would make an account until then.
  else if (known.is === "on" && Date.now() - state.question.since < SETTLES) stop = "Microsoft's setup changed minutes ago, so what comes after the code isn't known until the next look or two";
  // After a failure one try that passes can be luck, or a letter that took too long.
  let last;
  for (let passed = 0; passed < (state.down ? 2 : 1); passed += 1) {
    try {
      last = await attempt(use, { stop, known });
    } catch (error) {
      if (error.landed) return landed(use, error, known);
      throw error;
    }
  }
  // What came before the code works, so an outage that was after it isn't over, and one before it is.
  if (last.stop?.code) throw last.stop;
  if (last.stop && state.down?.after && known.is !== "off") {
    if (state.down.seen > 1) return stillDown(Object.assign(state.down, { tried: Date.now() }));
    throw unread("not-known-yet", `Sign-up failed after the code at ${clock(state.down.at)} UTC, and this look stopped at the code: ${last.stop}.`);
  }
  delete state.down;
  delete state.dim;
  const took = `(${((Date.now() - began) / 1000).toFixed(0)} s)`;
  if (last.stop) return finish("OK", "", `it only got as far as the emailed code; ${last.stop} ${took}.`);
  return finish("OK", "", `someone new can sign up by email: Microsoft took the code and Desk has room for them. Nothing was made ${took}.`);
}

// The code was taken and nobody asked Desk. That made an account, or the address had one, so no later look does it again until a person has looked.
async function landed(use, { address }, before) {
  const now = await question(use).catch(() => null);
  const same = now?.which === before.which;
  const why = same ? "though it is set up to ask. Either it just made that account, and then the daily limit isn't working, or the address had one. Newcomers can still get in" : `and ${now ? "its setup changed during that look" : "its setup couldn't be read after it"}, so whether the daily limit works isn't known`;
  state.landed = { word: same ? "DOWN" : "UNREAD", sentence: `Microsoft took the code and signed ${address} in without asking Desk, ${why}. Delete that user in Entra. ${README} When it's settled, run: node sign-up-check.mjs again` };
  return finish(state.landed.word, "account-made", state.landed.sentence);
}

// Each code is a string of its own, which is how the census of agent cards finds it.
if (process.argv[2] === "again") {
  delete state.landed;
  delete state.down;
  delete state.dim;
  keep();
  console.log("The next look goes all the way again.");
} else if (process.argv[2]) {
  console.log(`${"unknown-word"}: say nothing for a look, or again.`);
  process.exitCode = 2;
} else if (!(await myTurn())) {
  console.log(`UNREAD ${"already-looking"}: another look is still running.`);
  process.exitCode = 78;
} else {
  setTimeout(() => cannotTell(unread("too-slow", `The look took over ${Math.round(LOOK / MINUTE)} minutes on this computer.`)), LOOK).unref();
  await look().catch((error) => {
    if (!error.failed) return cannotTell(error);
    return napped() ? cannotTell(unread("slept", "This computer slept during the look.")) : down(error);
  });
}
