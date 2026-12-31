// What sign-up-check.mjs says, in a real browser, against the real Worker in Cloudflare's simulator and made-up pages of Microsoft's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { NEW_A_DAY } from "../src/accounts.js";
import { CHECK_ADDRESS, CHECK_KEY, startService } from "./service.js";

const CHECK = fileURLToPath(new URL("../sign-up-check.mjs", import.meta.url));
const CLIENT = "the-app";
const BROKEN = "Something went wrong. AADSTS1100001: Non-retryable error has occurred.";
let service, home, graph, microsoft, settings, letters;

// Microsoft: a page for the address, one for the code, and then what `microsoft.then` does with a newcomer whose code was right.
const html = (response, body) => response.writeHead(200, { "content-type": "text/html" }).end(`<body>${body}</body>`);
async function pages(url, sent, response) {
  if (url.pathname.endsWith("/never")) {
    microsoft.scripts = (microsoft.scripts ?? 0) + 1;
    return microsoft.slowHere && microsoft.scripts > 1 ? response.end() : undefined;
  }
  if (url.pathname.endsWith("/authorize")) {
    microsoft.asked = Object.fromEntries(url.searchParams);
    if (microsoft.opens) return microsoft.opens(response);
    return html(response, microsoft.front ?? `<form method="post" action="/pages/email">Create account <input type="email" name="email"><button>Next</button></form>`);
  }
  if (url.pathname.endsWith("/email")) {
    microsoft.addresses.push(sent.get("email"));
    // The newest letter first, among one from somebody else and the last try's.
    if (microsoft.lost > 0) microsoft.lost -= 1;
    else if (microsoft.mails) letters.unshift({ receivedAt: new Date().toISOString(), sender: "x", subject: "Hello", text: "Your code is 99999999" }, { receivedAt: new Date().toISOString(), sender: "m", subject: "Your Ouro account verification code", text: microsoft.letter(microsoft.addresses.length) });
    writeFileSync(join(home, "letters.json"), JSON.stringify(letters));
    return html(response, `<form method="post" action="/pages/code">Enter code <input name="code"><button>Next</button></form>`);
  }
  microsoft.codes.push(sent.get("code"));
  await microsoft.then(microsoft.addresses.at(-1), response);
}
async function asksDesk(address, response) {
  const answer = await service.ouro.askAbout({ email: address.toUpperCase() });
  const { title, message } = (await answer.json()).data.actions[0];
  html(response, title ? `${title} ${message}` : "Add details");
}
const makesAccount = (address, response) => response.writeHead(302, { location: `${microsoft.asked.redirect_uri}?code=x&state=${microsoft.asked.state}` }).end();
const errs = (address, response) => html(response, BROKEN);

before(async () => {
  service = await startService();
  service.ouro.pages = pages;
  graph = createServer((request, response) => response.end(JSON.stringify({ value: request.url.includes("Listeners") ? settings.listeners : settings.extensions }))).listen(0, "127.0.0.1");
  await once(graph, "listening");
});
after(async () => { graph?.close(); await service?.close(); });
beforeEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = mkdtempSync(join(tmpdir(), "sign-up-check-"));
  mkdirSync(join(home, "state"));
  writeFileSync(join(home, "az"), "#!/bin/sh\necho token\n", { mode: 0o755 });
  writeFileSync(join(home, "letters.json"), "[]");
  writeFileSync(join(home, "state/settings.json"), JSON.stringify({ address: CHECK_ADDRESS, key: CHECK_KEY, letters: `cat "${home}/letters.json" #` }));
  letters = [];
  // Set up long ago, so that nothing is put down to a change just made.
  writeFileSync(join(home, "state/state.json"), JSON.stringify({ question: { which: "extension listener", since: 1 } }));
  settings = {
    extensions: [{ id: "extension", endpointConfiguration: { targetUrl: `${service.url}/newcomer` } }],
    listeners: [{ id: "listener", "@odata.type": "#microsoft.graph.onAttributeCollectionStartListener", conditions: { applications: { includeApplications: [{ appId: CLIENT }] } }, handler: { customExtension: { id: "extension" } } }],
  };
  microsoft = { addresses: [], codes: [], mails: true, letter: (n) => `Account verification code\n\nThe code will only work for 30 minutes.\n\nAccount verification code:\n\n1234567${n % 10}\n\n[Privacy](https://go.example/?LinkId=521839)`, then: asksDesk };
});
after(() => rmSync(home, { recursive: true, force: true }));

const look = (env = {}, ...args) =>
  new Promise((done) => execFile(process.execPath, [CHECK, ...args], { env: { ...process.env, PATH: `${home}:${process.env.PATH}`, FOLDER: join(home, "state"), SERVICE: service.url, TENANT: "t", CLIENT, GRAPH: `http://127.0.0.1:${graph.address().port}`, HALF_WAIT: "1", PAUSE: "0", MAIL_WAIT: "6000", PAGE_WAIT: "8000", ...env } }, (error, said, more) => {
    assert.match(said, /^[^\n]+\n$/, `one line, whatever happens: ${said}${more}`);
    done({ said, code: error?.code ?? 0 });
  }));
const letter = (code) => ({ receivedAt: new Date().toISOString(), sender: "m", subject: "Your Ouro account verification code", text: `Account verification code: ${code}` });
const refuses = (response) => html(response, `That code is incorrect <form method="post" action="/pages/code">Enter code <input name="code"><button>Next</button></form>`);
const saved = () => JSON.parse(readFileSync(join(home, "state/state.json"), "utf8"));
const kept = async () => JSON.stringify([await service.rows("SELECT * FROM counts ORDER BY name"), await service.rows("SELECT key FROM limits ORDER BY key"), await service.rows("SELECT id FROM accounts")]);

test("a newcomer gets as far as Desk's answer, and nothing is made or counted", async () => {
  const had = await kept();
  const { said, code } = await look();
  assert.match(said, /^OK someone new can sign up by email/);
  assert.equal(code, 0);
  assert.equal(microsoft.asked.prompt, "create");
  assert.equal(microsoft.asked.redirect_uri, `${service.url}/callback`);
  assert.deepEqual(microsoft.codes, ["12345671"]);
  assert.equal(await kept(), had);
  // Nor when somebody new came today already.
  await service.ouro.askAbout({ email: "somebody@mail.example" });
  const more = await kept();
  assert.match((await look()).said, /^OK someone new/);
  assert.equal(await kept(), more);
  await service.rows("DELETE FROM counts WHERE name = 'new_person'");
  await service.rows("DELETE FROM limits");
});

test("when Microsoft wouldn't ask Desk, it stops before the code that makes an account", async () => {
  settings = { extensions: [], listeners: [] };
  assert.match((await look()).said, /^OK it only got as far as the emailed code; nothing after it was tried/);
  assert.deepEqual(microsoft.codes, []);
});

test("each look tries for itself, and after two failed ones the line stands without more sign-ups until two tries pass", async () => {
  microsoft.then = errs;
  for (const tries of [1, 2]) {
    const { said, code } = await look({ PAUSE: "600000" });
    assert.match(said, /^DOWN microsoft-error: .*AADSTS1100001/);
    assert.equal(code, 1);
    assert.equal(microsoft.addresses.length, tries);
  }
  assert.match((await look({ PAUSE: "600000" })).said, /^DOWN microsoft-error: .*seen at/);
  assert.equal(microsoft.addresses.length, 2);
  microsoft.then = asksDesk;
  assert.match((await look()).said, /^OK /);
  assert.equal(microsoft.addresses.length, 4);
});

test("trouble that has passed a minute later isn't seen twice", async () => {
  microsoft.then = errs;
  assert.match((await look({ PAUSE: "600000" })).said, /^DOWN /);
  microsoft.then = asksDesk;
  assert.match((await look({ PAUSE: "600000" })).said, /^OK /);
  let tries = 0;
  microsoft.then = errs;
  await look();
  microsoft.then = (...one) => ((tries += 1) === 1 ? asksDesk(...one) : errs(...one));
  assert.match((await look()).said, /^DOWN /, "one try that passes doesn't end it");
});

test("whatever Microsoft shows a newcomer instead of the next page is DOWN, and only a limit on the check itself isn't", async () => {
  for (const [front, line] of [["Service Unavailable HTTP Error 503", /^DOWN microsoft-error/], ["Please wait", /^DOWN stuck/], ["", /^DOWN stuck/], ["Too many requests. Try later.", /^DOWN microsoft-error/], ["Sorry, but we're having trouble signing you in. AADSTS90055", /^DOWN microsoft-error/], ["You have tried too many times.", /^UNREAD check-limited/]]) {
    microsoft.front = front;
    assert.match((await look()).said, line, front);
  }
  microsoft.front = undefined;
  microsoft.then = (address, response) => html(response, "Please wait");
  assert.match((await look()).said, /^DOWN stuck/);
});

test("a Desk that doesn't answer is DOWN from a computer that is online, and UNREAD from one that isn't", async () => {
  const nowhere = "http://127.0.0.1:9";
  assert.match((await look({ SERVICE: nowhere })).said, /^DOWN (question-half-set-up|desk-not-reached)/);
  settings = { extensions: [], listeners: [] };
  assert.match((await look({ SERVICE: nowhere })).said, /^DOWN desk-not-reached/);
  assert.match((await look({ SERVICE: nowhere, GRAPH: nowhere })).said, /^UNREAD offline/);
});

test("a Desk that sends nobody to sign in is DOWN", async () => {
  settings = { extensions: [], listeners: [] };
  for (const status of [404, 403, 200]) {
    const desk = createServer((request, response) => response.writeHead(request.url.startsWith("/newcomer") ? 404 : status).end()).listen(0, "127.0.0.1");
    await once(desk, "listening");
    const { said } = await look({ SERVICE: `http://127.0.0.1:${desk.address().port}` });
    desk.close();
    assert.match(said, /^DOWN desk-error/, `${status}`);
  }
});

test("half of Microsoft's setup is DOWN, whichever half it is", async () => {
  const { extensions, listeners } = settings;
  for (const half of [{ extensions, listeners: [] }, { extensions: [], listeners }]) {
    settings = half;
    assert.match((await look()).said, /^DOWN question-half-set-up/);
    rmSync(join(home, "state/state.json"));
  }
  assert.deepEqual(microsoft.addresses, []);
});

test("an account made without asking Desk is DOWN, and no later look makes another until someone says so", async () => {
  microsoft.then = makesAccount;
  const had = await kept();
  for (let looks = 0; looks < 2; looks += 1) assert.match((await look()).said, /^DOWN account-made: .*sign-up-check@mail\.example/);
  assert.equal(microsoft.codes.length, 1);
  assert.equal(await kept(), had, "Desk never saw it come back");
  await look({}, "again");
  microsoft.then = asksDesk;
  assert.match((await look()).said, /^OK someone new/);
});

test("an account made in a look that couldn't read the settings afterwards stays UNREAD until someone says so", async () => {
  writeFileSync(join(home, "az"), `#!/bin/sh\n[ ! -e "${home}/made" ] && echo token\n`, { mode: 0o755 });
  microsoft.then = (...one) => {
    writeFileSync(join(home, "made"), "");
    makesAccount(...one);
  };
  for (let looks = 0; looks < 2; looks += 1) assert.match((await look()).said, /^UNREAD account-made: .*sign-up-check@mail\.example/);
  assert.equal(microsoft.codes.length, 1);
});

test("just after the setup changed, no code is entered", async () => {
  rmSync(join(home, "state/state.json"));
  microsoft.then = makesAccount;
  for (let looks = 0; looks < 2; looks += 1) assert.match((await look()).said, /^OK it only got as far as .*changed minutes ago/);
  assert.deepEqual(microsoft.codes, []);
  writeFileSync(join(home, "state/state.json"), JSON.stringify({ question: { which: "extension listener", since: Date.now() - 16 * 60_000 } }));
  microsoft.then = asksDesk;
  assert.match((await look()).said, /^OK someone new/);
});

test("when the settings can't be read, trouble before the code is still DOWN, and none is UNREAD", async () => {
  writeFileSync(join(home, "az"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.match((await look()).said, /^UNREAD settings-not-read/);
  assert.deepEqual(microsoft.codes, []);
  microsoft.mails = false;
  assert.match((await look()).said, /^DOWN no-code/);
});

test("no code is DOWN when the mailbox can be read, and UNREAD when it can't", async () => {
  microsoft.mails = false;
  assert.match((await look()).said, /^DOWN no-code/);
  rmSync(join(home, "state/state.json"));
  rmSync(join(home, "letters.json"));
  const { said, code } = await look();
  assert.match(said, /^UNREAD mail-not-read/);
  assert.equal(code, 78);
});

test("a mailbox that fails now and then hides nothing, and its trouble shows neither the command nor a letter", async () => {
  const use = (letters) => writeFileSync(join(home, "state/settings.json"), JSON.stringify({ address: CHECK_ADDRESS, key: CHECK_KEY, letters }));
  // Every second time it fails.
  writeFileSync(join(home, "mail"), `#!/bin/sh\nif [ -e "${home}/odd" ]; then rm "${home}/odd"; exit 1; fi\ntouch "${home}/odd"\ncat "${home}/letters.json"\n`, { mode: 0o755 });
  use(`"${home}/mail"`);
  assert.match((await look()).said, /^OK someone new/);
  microsoft.mails = false;
  assert.match((await look()).said, /^DOWN no-code/);
  for (const letters of ["exit 3; : MARKER", "echo MARKER #"]) {
    use(letters);
    const { said } = await look();
    assert.match(said, /^UNREAD mail-not-read/);
    assert.doesNotMatch(said, /MARKER/);
  }
});

test("a code that takes longer is waited for in the second look", async () => {
  microsoft.lost = 1;
  assert.match((await look()).said, /^DOWN no-code/);
  microsoft.mails = false;
  setTimeout(() => writeFileSync(join(home, "letters.json"), JSON.stringify([{ receivedAt: new Date().toISOString(), sender: "no-reply@microsoft.example", subject: "Your code", text: "Your code: 12345671" }])), 9_000);
  assert.notEqual((await look({ MAIL_WAIT: "12000", LOOK_WAIT: "16000" })).said.split(" ")[1], "no-code:", "past the first look's half");
  assert.equal(microsoft.codes[0], "12345671");
});

test("a letter an earlier look gave up on isn't held against this one", async () => {
  microsoft.lost = 1;
  assert.match((await look()).said, /^DOWN no-code/);
  letters = [{ receivedAt: new Date(Date.now() - 1).toISOString(), sender: "m", subject: "Your Ouro account verification code", text: "Account verification code: 11111111" }];
  writeFileSync(join(home, "letters.json"), JSON.stringify(letters));
  microsoft.lost = 1;
  microsoft.then = (address, response) => {
    if (microsoft.codes.at(-1) !== "11111111") return asksDesk(address, response);
    letters.unshift({ receivedAt: new Date().toISOString(), sender: "m", subject: "Your Ouro account verification code", text: "Account verification code: 22222222" });
    writeFileSync(join(home, "letters.json"), JSON.stringify(letters));
    refuses(response);
  };
  assert.match((await look()).said, /^OK someone new/);
  assert.deepEqual(microsoft.codes.slice(0, 2), ["11111111", "22222222"]);
  microsoft.then = (address, response) => refuses(response);
  assert.match((await look()).said, /^DOWN code-refused/);
});

test("trouble that lasts doesn't ask for a code every minute", async () => {
  writeFileSync(join(home, "az"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  for (let looks = 0; looks < 5; looks += 1) assert.match((await look({ PAUSE: "600000" })).said, /^UNREAD settings-not-read/);
  assert.equal(microsoft.addresses.length, 3);
  microsoft.mails = false;
  assert.match((await look()).said, /^DOWN no-code/);
});

test("an outage after the code ends only when sign-up gets past it, or no longer asks Desk", async () => {
  microsoft.then = errs;
  await look();
  settings.extensions[0].id = settings.listeners[0].handler.customExtension.id = "another";
  assert.match((await look()).said, /^UNREAD not-known-yet/);
  settings = { extensions: [], listeners: [] };
  assert.match((await look()).said, /^OK it only got as far as/);
});

test("Microsoft being down everywhere is DOWN, and a browser that dies here isn't", async () => {
  const chrome = ["/opt/google/chrome/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
  writeFileSync(join(home, "chrome"), `#!/bin/sh\n"${chrome}" "$@" &\nsleep 3\nkill $!\n`, { mode: 0o755 });
  microsoft.front = "Please wait";
  assert.match((await look({ CHROME: join(home, "chrome") })).said, /^UNREAD browser-trouble/);
  microsoft.front = undefined;
  service.ouro.pages = (url, sent, response) => response.destroy();
  try {
    // The settings can't be read either, and Desk still answers.
    assert.match((await look({ GRAPH: "http://127.0.0.1:9" })).said, /^DOWN microsoft-error/);
  } finally {
    service.ouro.pages = pages;
  }
});

test("a page of Microsoft's that no browser can open is DOWN, and one only this browser is slow with isn't", async () => {
  const to = (location) => (response) => response.writeHead(302, { location }).end();
  for (const opens of [(response) => to(`/pages/authorize?n=${Math.random()}`)(response), to("http://127.0.0.1:9/"), (response) => response.writeHead(403).end()]) {
    microsoft.opens = opens;
    assert.match((await look()).said, /^DOWN microsoft-error/);
  }
  // Its server leaves a script, or the page itself, unanswered.
  microsoft.opens = null;
  microsoft.front = `<script src="/pages/never"></script>`;
  assert.match((await look()).said, /^DOWN microsoft-error: .*still loading/);
  microsoft.opens = (response) => response.writeHead(200, { "content-type": "text/html" }).write("<html>");
  assert.match((await look()).said, /^DOWN microsoft-error/);
  // Anyone else gets what this browser is still waiting for.
  Object.assign(microsoft, { opens: null, slowHere: true, scripts: 0 });
  assert.match((await look()).said, /^UNREAD browser-trouble: .*couldn't finish loading/);
});

test("an outage after the code outlasts another failure and a setup made again", async () => {
  microsoft.then = errs;
  await look();
  microsoft.mails = false;
  assert.match((await look()).said, /^DOWN no-code/);
  microsoft.mails = true;
  settings.extensions[0].id = settings.listeners[0].handler.customExtension.id = "another";
  assert.match((await look()).said, /^DOWN no-code: .*seen at/);
  const asked = microsoft.addresses.length;
  assert.match((await look({ PAUSE: "600000" })).said, /^DOWN /);
  assert.equal(microsoft.addresses.length, asked, "and it doesn't ask for a code each time");
  writeFileSync(join(home, "state/state.json"), JSON.stringify({ ...saved(), question: { ...saved().question, since: 1 } }));
  microsoft.then = asksDesk;
  assert.match((await look()).said, /^OK someone new/);
});

test("a letter still on its way when a try passes isn't held against the next", async () => {
  microsoft.lost = 1;
  assert.match((await look()).said, /^DOWN no-code/);
  microsoft.then = async (address, response) => {
    if (microsoft.codes.at(-1) === "11111111") {
      letters.unshift(letter("22222222"));
      writeFileSync(join(home, "letters.json"), JSON.stringify(letters));
      return refuses(response);
    }
    // The first try has passed, and now the old letter comes in place of the second's own.
    if (microsoft.codes.length === 1) {
      microsoft.lost = 1;
      letters.unshift(letter("11111111"));
      writeFileSync(join(home, "letters.json"), JSON.stringify(letters));
    }
    return asksDesk(address, response);
  };
  assert.match((await look({ MAIL_WAIT: "20000" })).said, /^OK someone new/);
  assert.deepEqual(microsoft.codes.slice(1), ["11111111", "22222222"]);
});

test("a page that is slow to take the right code after an old one isn't a second refusal", async () => {
  writeFileSync(join(home, "state/state.json"), JSON.stringify({ ...saved(), owed: Date.now() - 60_000 }));
  microsoft.then = async (address, response) => {
    if (microsoft.codes.length > 1) await new Promise((done) => setTimeout(done, 7_000));
    if (microsoft.codes.length > 1) return asksDesk(address, response);
    letters.unshift(letter("22222222"));
    writeFileSync(join(home, "letters.json"), JSON.stringify(letters));
    refuses(response);
  };
  assert.match((await look({ PAGE_WAIT: "40000" })).said, /^OK someone new/);
});

test("a look this computer slept through blames nobody", async () => {
  microsoft.then = (address, response) => {
    // Stopped and started again, as sleep does to it.
    const id = Number.parseInt(readFileSync(join(home, "state/lock"), "utf8"), 10);
    process.kill(id, "SIGSTOP");
    setTimeout(() => { process.kill(id, "SIGCONT"); errs(address, response); }, 6_000);
  };
  assert.match((await look({ NAP: "4000" })).said, /^UNREAD slept/);
  assert.ok(!saved().down);
});

test("every look prints one line, whatever its folder does", async () => {
  writeFileSync(join(home, "file"), "");
  const { said, code } = await look({ FOLDER: join(home, "file/state") });
  assert.match(said, /^UNREAD not-checked/);
  assert.equal(code, 78);
  chmodSync(join(home, "state"), 0o500);
  try {
    assert.match((await look()).said, /^UNREAD/);
  } finally {
    chmodSync(join(home, "state"), 0o700);
  }
});

test("only a look that is really running keeps another from starting", async () => {
  writeFileSync(join(home, "state/lock"), `${process.pid} some other time`);
  assert.match((await look()).said, /^OK /);
  const both = await Promise.all([look(), look()]);
  assert.deepEqual(both.map(({ said }) => said.split(/[ :]/).slice(0, 2).join(" ")).sort(), ["OK someone", "UNREAD already-looking"]);
});

test("Desk's own failure is DOWN", async () => {
  await service.rows("ALTER TABLE limits RENAME TO away");
  try {
    assert.match((await look()).said, /^DOWN desk-refuses-newcomers/);
  } finally {
    await service.rows("ALTER TABLE away RENAME TO limits");
  }
});

test("a Desk that doesn't know the check is asked for a code and no more", async () => {
  for (const settings of [{ address: "another@mail.example", key: CHECK_KEY }, { address: CHECK_ADDRESS, key: "wrong" }, { address: CHECK_ADDRESS }]) {
    writeFileSync(join(home, "state/settings.json"), JSON.stringify({ letters: `cat "${home}/letters.json" #`, ...settings }));
    assert.match((await look()).said, /^UNREAD check-not-known/);
  }
  assert.deepEqual(microsoft.codes, []);
  assert.ok(!existsSync(join(home, "state/lock")));
  assert.ok(!saved().down);
});

test("a day with no places left and a code Microsoft refuses are DOWN", async () => {
  const today = new Date().toISOString().slice(0, 10);
  await service.rows(`INSERT INTO counts VALUES ('${today}', 0, 'new_person', ${NEW_A_DAY})`);
  try {
    assert.match((await look()).said, /^DOWN full-today/);
  } finally {
    await service.rows("DELETE FROM counts WHERE name = 'new_person'");
  }
  writeFileSync(join(home, "state/state.json"), JSON.stringify({ question: { which: "extension listener", since: 1 } }));
  microsoft.then = (address, response) => html(response, "That code didn't work. Check the code and try again.");
  assert.match((await look()).said, /^DOWN code-refused/);
});

test("a letter that is only HTML is read, and one without a code is UNREAD", async () => {
  microsoft.letter = () => `<style>.c{color:#12345678}</style><p>Account verification code:</p><p class="c"><b>12345671</b></p>`;
  assert.match((await look()).said, /^OK someone new/);
  assert.deepEqual(microsoft.codes, ["12345671"]);
  microsoft.letter = () => "Account verification code: see https://go.example/?LinkId=521839 or use code 12345672";
  assert.match((await look()).said, /^OK someone new/);
  assert.equal(microsoft.codes.at(-1), "12345672");
  microsoft.letter = () => "Account verification code: see https://go.example/?LinkId=521839";
  assert.match((await look()).said, /^UNREAD letter-not-known/);
});

test("only the check's own address is turned away as the check", async () => {
  const title = async (email, identities) => (await (await service.ouro.askAbout({ email, identities })).json()).data.actions[0].title;
  assert.match(await title(CHECK_ADDRESS.toUpperCase()), /sign-up check got through/);
  assert.equal(await title(`x${CHECK_ADDRESS}`), undefined);
  for (const issuerAssignedId of [null, undefined, 7]) assert.equal(await title("", [{ issuerAssignedId }]), undefined);
});
