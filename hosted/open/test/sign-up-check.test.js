import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { CHECK_ADDRESS, CHECK_KEY } from "./service.js";
import { service, home, microsoft, settings, html, pages, asksDesk, makesAccount, errs, look, saved, kept } from "./sign-up.js";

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
  Object.assign(settings, { extensions: [], listeners: [] });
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
  Object.assign(settings, { extensions: [], listeners: [] });
  assert.match((await look({ SERVICE: nowhere })).said, /^DOWN desk-not-reached/);
  assert.match((await look({ SERVICE: nowhere, GRAPH: nowhere })).said, /^UNREAD offline/);
});

test("a Desk that sends nobody to sign in is DOWN", async () => {
  Object.assign(settings, { extensions: [], listeners: [] });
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
    Object.assign(settings, half);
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

test("an outage after the code ends only when sign-up gets past it, or no longer asks Desk", async () => {
  microsoft.then = errs;
  await look();
  settings.extensions[0].id = settings.listeners[0].handler.customExtension.id = "another";
  assert.match((await look()).said, /^UNREAD not-known-yet/);
  Object.assign(settings, { extensions: [], listeners: [] });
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

test("only the check's own address is turned away as the check", async () => {
  const title = async (email, identities) => (await (await service.ouro.askAbout({ email, identities })).json()).data.actions[0].title;
  assert.match(await title(CHECK_ADDRESS.toUpperCase()), /sign-up check got through/);
  assert.equal(await title(`x${CHECK_ADDRESS}`), undefined);
  for (const issuerAssignedId of [null, undefined, 7]) assert.equal(await title("", [{ issuerAssignedId }]), undefined);
});
