// What sign-up-check.mjs says, in a real browser, against the real Worker in Cloudflare's simulator and made-up pages of Microsoft's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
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

export { service, home, microsoft, settings, letters, html, pages, asksDesk, makesAccount, errs, look, letter, refuses, saved, kept };
