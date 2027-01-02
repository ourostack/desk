import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NEW_A_DAY } from "../src/accounts.js";
import { CHECK_ADDRESS, CHECK_KEY } from "./service.js";
import { service, home, microsoft, settings, letters, html, asksDesk, errs, look, letter, refuses, saved } from "./sign-up.js";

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
  letters.push({ receivedAt: new Date(Date.now() - 1).toISOString(), sender: "m", subject: "Your Ouro account verification code", text: "Account verification code: 11111111" });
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
