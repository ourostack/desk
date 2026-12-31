// What sign-up-check.mjs says, in a real browser, against the real Worker in Cloudflare's simulator and made-up pages of Microsoft's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CHECK_KEY, startService } from "./service.js";

const CHECK = fileURLToPath(new URL("../sign-up-check.mjs", import.meta.url));
const CLIENT = "the-app";
const BROKEN = "Something went wrong. AADSTS1100001: Non-retryable error has occurred.";
let service, home, graph, microsoft, settings;

// Microsoft: a page for the address, one for the code, and then what `microsoft.then` does with a newcomer whose code was right.
const html = (response, body) => response.writeHead(200, { "content-type": "text/html" }).end(`<body>${body}</body>`);
async function pages(url, sent, response) {
  if (url.pathname.endsWith("/authorize")) {
    microsoft.asked = Object.fromEntries(url.searchParams);
    return html(response, microsoft.front ?? `<form method="post" action="/pages/email">Create account <input type="email" name="email"><button>Next</button></form>`);
  }
  if (url.pathname.endsWith("/email")) {
    microsoft.addresses.push(sent.get("email"));
    if (microsoft.mails) {
      const id = microsoft.addresses.length;
      writeFileSync(join(home, `letter-${100 + id}`), `Your code is <b>1234567${id % 10}</b>`);
      writeFileSync(join(home, "letters.json"), JSON.stringify({ data: [{ id, topic_id: 100 + id }] }));
    }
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
  writeFileSync(join(home, "hey"), `#!/bin/sh\n[ -e "${home}/no-mail" ] && exit 1\ncase "$1" in search) cat "${home}/letters.json" ;; thread) cat "${home}/letter-$3" ;; trash) echo "$2" >> "${home}/trashed" ;; esac\n`, { mode: 0o755 });
  writeFileSync(join(home, "letters.json"), JSON.stringify({ data: [] }));
  writeFileSync(join(home, "state/settings.json"), JSON.stringify({ key: CHECK_KEY, mailbox: "sam@example.com" }));
  // Set up long ago, so that nothing is put down to a change just made.
  writeFileSync(join(home, "state/state.json"), JSON.stringify({ question: { which: "extension listener", since: 1 } }));
  settings = {
    extensions: [{ id: "extension", endpointConfiguration: { targetUrl: `${service.url}/newcomer` } }],
    listeners: [{ id: "listener", "@odata.type": "#microsoft.graph.onAttributeCollectionStartListener", conditions: { applications: { includeApplications: [{ appId: CLIENT }] } }, handler: { customExtension: { id: "extension" } } }],
  };
  microsoft = { addresses: [], codes: [], mails: true, then: asksDesk };
});
after(() => rmSync(home, { recursive: true, force: true }));

const look = (env = {}, ...args) =>
  new Promise((done) => execFile(process.execPath, [CHECK, ...args], { env: { ...process.env, PATH: `${home}:${process.env.PATH}`, FOLDER: join(home, "state"), SERVICE: service.url, TENANT: "t", CLIENT, GRAPH: `http://127.0.0.1:${graph.address().port}`, HALF_WAIT: "1", PAUSE: "0", MAIL_WAIT: "6000", ...env } }, (error, said, more) => {
    assert.match(said, /^[^\n]+\n$/, `one line, whatever happens: ${said}${more}`);
    done({ said, code: error?.code ?? 0 });
  }));
const kept = async () => JSON.stringify([await service.rows("SELECT * FROM counts ORDER BY name"), await service.rows("SELECT key FROM limits ORDER BY key"), await service.rows("SELECT id FROM accounts")]);

test("a newcomer gets as far as Desk's answer, and nothing is made, counted or left in the mailbox", async () => {
  const had = await kept();
  const { said, code } = await look();
  assert.match(said, /^OK someone new can sign up by email/);
  assert.equal(code, 0);
  assert.equal(microsoft.asked.prompt, "create");
  assert.equal(microsoft.asked.redirect_uri, `${service.url}/callback`);
  assert.deepEqual(microsoft.codes, ["12345671"]);
  assert.equal(readFileSync(join(home, "trashed"), "utf8"), "1\n");
  assert.equal(await kept(), had);
});

test("when Microsoft wouldn't ask Desk, it stops before the code that makes an account", async () => {
  settings = { extensions: [], listeners: [] };
  assert.match((await look()).said, /^OK as far as the emailed code; nothing after it was tried/);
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
  for (let looks = 0; looks < 2; looks += 1) assert.match((await look()).said, /^DOWN account-made: .*sam\+check-/);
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
  assert.match((await look()).said, /^OK as far as/);
  assert.equal(microsoft.codes.length, 1);
});

test("no code is DOWN when the mailbox can be read, and UNREAD when it can't", async () => {
  microsoft.mails = false;
  assert.match((await look()).said, /^DOWN no-code/);
  rmSync(join(home, "state/state.json"));
  writeFileSync(join(home, "no-mail"), "");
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
  writeFileSync(join(home, "state/settings.json"), JSON.stringify({ key: "another", mailbox: "sam@example.com" }));
  assert.match((await look()).said, /^UNREAD check-not-known/);
  assert.deepEqual(microsoft.addresses, []);
  assert.ok(!existsSync(join(home, "state/lock")));
});

test("only an address marked with the key is the check's", async () => {
  const mark = (key) => createHmac("sha256", key).update("0123456789ab").digest("hex").slice(0, 20);
  const title = async (key) => (await (await service.ouro.askAbout({ email: `sam+check-0123456789ab-${mark(key)}@example.com` })).json()).data.actions[0].title;
  assert.match(await title(CHECK_KEY), /sign-up check got through/);
  assert.equal(await title("a guess"), undefined);
});
