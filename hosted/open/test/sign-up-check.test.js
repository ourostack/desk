// What sign-up-check.mjs says, in a real browser, against the real Worker in Cloudflare's simulator and made-up pages of Microsoft's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { NEW_A_DAY } from "../src/accounts.js";
import { CHECK_ADDRESS, startService } from "./service.js";

const CHECK = fileURLToPath(new URL("../sign-up-check.mjs", import.meta.url));
const CLIENT = "the-app";
const BROKEN = "Something went wrong. AADSTS1100001: Non-retryable error has occurred.";
let service, home, graph, microsoft, settings, letters;

// Microsoft: a page for the address, one for the code, and then what `microsoft.then` does with a newcomer whose code was right.
const html = (response, body) => response.writeHead(200, { "content-type": "text/html" }).end(`<body>${body}</body>`);
async function pages(url, sent, response) {
  if (url.pathname.endsWith("/authorize")) {
    microsoft.asked = Object.fromEntries(url.searchParams);
    return html(response, microsoft.front ?? `<form method="post" action="/pages/email">Create account <input type="email" name="email"><button>Next</button></form>`);
  }
  if (url.pathname.endsWith("/email")) {
    microsoft.addresses.push(sent.get("email"));
    // The newest letter first, among one from somebody else and the last try's.
    if (microsoft.mails) letters.unshift({ receivedAt: new Date().toISOString(), sender: "x", subject: "Hello", text: "Your code is 99999999" }, { receivedAt: new Date().toISOString(), sender: "m", subject: "Your Ouro account verification code", text: microsoft.letter(microsoft.addresses.length) });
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
  writeFileSync(join(home, "state/settings.json"), JSON.stringify({ address: CHECK_ADDRESS, letters: `cat "${home}/letters.json" #` }));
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
  new Promise((done) => execFile(process.execPath, [CHECK, ...args], { env: { ...process.env, PATH: `${home}:${process.env.PATH}`, FOLDER: join(home, "state"), SERVICE: service.url, TENANT: "t", CLIENT, GRAPH: `http://127.0.0.1:${graph.address().port}`, HALF_WAIT: "1", PAUSE: "0", MAIL_WAIT: "6000", ...env } }, (error, said, more) => {
    assert.match(said, /^[^\n]+\n$/, `one line, whatever happens: ${said}${more}`);
    done({ said, code: error?.code ?? 0 });
  }));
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
});

test("when Microsoft wouldn't ask Desk, it stops before the code that makes an account", async () => {
  settings = { extensions: [], listeners: [] };
  assert.match((await look()).said, /^OK it only got as far as the emailed code; nothing after it was tried/);
  assert.deepEqual(microsoft.codes, []);
});

test("an error after the code is DOWN, stands without more sign-ups, and ends once two tries pass", async () => {
  microsoft.then = errs;
  const { said, code } = await look();
  assert.match(said, /^DOWN microsoft-error: .*AADSTS1100001/);
  assert.equal(code, 1);
  assert.equal(microsoft.addresses.length, 2);
  assert.match((await look({ PAUSE: "600000" })).said, /^DOWN microsoft-error: .*seen at/);
  assert.equal(microsoft.addresses.length, 2);
  microsoft.then = asksDesk;
  assert.match((await look()).said, /^OK /);
  assert.equal(microsoft.addresses.length, 4);
});

test("a try that fails in each of two looks is DOWN, though another try passes", async () => {
  let tries = 0;
  microsoft.then = (...one) => ((tries += 1) === 1 ? errs(...one) : asksDesk(...one));
  assert.match((await look()).said, /^OK .*One try failed first/);
  tries = 0;
  assert.match((await look()).said, /^DOWN microsoft-error/);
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

test("just after the setup changed, an account made is UNREAD", async () => {
  rmSync(join(home, "state/state.json"));
  microsoft.then = makesAccount;
  assert.match((await look()).said, /^UNREAD question-just-changed/);
  assert.match((await look()).said, /^OK it only got as far as/);
  assert.equal(microsoft.codes.length, 1);
});

test("no code is DOWN when the mailbox can be read, and UNREAD when it can't", async () => {
  microsoft.mails = false;
  assert.match((await look()).said, /^DOWN no-code/);
  assert.equal(microsoft.addresses.length, 1, "a second long wait would tell nobody anything new");
  rmSync(join(home, "state/state.json"));
  rmSync(join(home, "letters.json"));
  const { said, code } = await look();
  assert.match(said, /^UNREAD mail-not-read/);
  assert.equal(code, 78);
});

test("Desk's own failure is DOWN", async () => {
  await service.rows("ALTER TABLE limits RENAME TO away");
  try {
    assert.match((await look()).said, /^DOWN desk-refuses-newcomers/);
  } finally {
    await service.rows("ALTER TABLE away RENAME TO limits");
  }
});

test("a Desk that doesn't know the check, a limit on the check and a page it doesn't know are UNREAD", async () => {
  microsoft.front = "Too many requests. Try later.";
  assert.match((await look()).said, /^UNREAD check-limited/);
  writeFileSync(join(home, "state/settings.json"), JSON.stringify({ address: "another@mail.example", letters: "echo '[]' #" }));
  assert.match((await look()).said, /^UNREAD check-not-known/);
  assert.deepEqual(microsoft.addresses, []);
  assert.ok(!existsSync(join(home, "state/lock")));
});

test("a day with no places left and a code Microsoft refuses are DOWN", async () => {
  const today = new Date().toISOString().slice(0, 10);
  await service.rows(`INSERT INTO counts VALUES ('${today}', 0, 'new_person', ${NEW_A_DAY})`);
  try {
    assert.match((await look()).said, /^DOWN full-today/);
  } finally {
    await service.rows("DELETE FROM counts WHERE name = 'new_person'");
  }
  rmSync(join(home, "state/state.json"));
  microsoft.then = (address, response) => html(response, "That code didn't work. Check the code and try again.");
  assert.match((await look()).said, /^DOWN code-refused/);
});

test("a letter that is only HTML is read, and one without a code is UNREAD", async () => {
  microsoft.letter = () => `<style>.c{color:#12345678}</style><p>Account verification code:</p><p class="c"><b>12345671</b></p>`;
  assert.match((await look()).said, /^OK someone new/);
  assert.deepEqual(microsoft.codes, ["12345671"]);
  microsoft.letter = () => "Account verification code: see https://go.example/?LinkId=521839";
  assert.match((await look()).said, /^UNREAD letter-not-known/);
});

test("only the check's own address is turned away as the check", async () => {
  const title = async (email) => (await (await service.ouro.askAbout({ email })).json()).data.actions[0].title;
  assert.match(await title(CHECK_ADDRESS.toUpperCase()), /sign-up check got through/);
  assert.equal(await title(`x${CHECK_ADDRESS}`), undefined);
});
