// The five-minute job has a desk on GitHub take in what changed there with nobody asking, while someone uses it, and stops when nobody does.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { indexed, retry } from "./alarms.js";
import { startService } from "./service.js";

let service;
before(async () => { service = await startService({ entry: "test/alarm-worker.js" }); });
beforeEach(() => service.renew());
after(() => service?.close());

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const day = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
const git = (at, args, input) => execFileSync("git", ["-C", at, ...args], { input, maxBuffer: 1e9 }).toString();
/** Adds a commit for each `[path, text]`, as many computers saving to GitHub do. */
function push(at, files) {
  const had = git(at, ["for-each-ref", "refs/heads/main"]);
  const sized = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  git(at, ["fast-import", "--quiet"], files.map(([path, text], n) => `commit refs/heads/main\ncommitter Sam <sam@example.com> ${1_798_000_000 + n} +0000\n${sized("Change")}${had && n === 0 ? "from refs/heads/main^0\n" : ""}M 100644 inline ${path}\n${sized(text)}`).join(""));
}
async function desk(id, words) {
  const repository = service.github.make(`ours/${id}`);
  push(repository.at, [["desks/sam/hello.md", `# Hello\n\n${words}\n`], ["desks/sam/list.md", "# List\n\n- tea\n"]]);
  const key = randomBytes(24).toString("base64url");
  await service.rows(`INSERT INTO accounts (id, ours, created, last, name, github) VALUES ('${id}', 1, '${day()}', '${day()}', '${id}', '${JSON.stringify({ installation: repository.installation, id: repository.id, name: `ours/${id}` })}')`);
  await service.rows(`INSERT INTO links (code, account, name) VALUES ('${createHash("sha256").update(key).digest("hex")}', '${id}', 'sam')`);
  const call = async (name, args) => (await (await fetch(`${service.url}/mcp/${key}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result.content[0].text;
  return {
    id,
    at: repository.at,
    looks: () => service.github.state.looks.filter((name) => name === `ours/${id}`).length,
    search: (words) => call("desk_search", { words }),
    save: (args) => call("desk_save", args),
    /** In how many minutes the job has it look again. */
    next: async () => ((await service.rows(`SELECT look FROM accounts WHERE id = '${id}'`))[0].look - Date.now()) / MINUTE,
    later: (minutes) => service.rows(`UPDATE accounts SET look = look - ${minutes * MINUTE} WHERE id = '${id}'`),
    lastUsed: (ago) => service.rows(`UPDATE accounts SET last = '${day(ago)}' WHERE id = '${id}'`),
  };
}
/** Stops the Worker and starts it again, so that nothing it held in memory is left. */
async function restart() {
  await service.stop();
  await service.start();
}
const timed = async (work) => { const began = Date.now(); const text = await work; return { text, ms: Date.now() - began }; };
const counted = async () => (await service.rows("SELECT sum(count) AS n FROM counts WHERE name = 'looked_itself'"))[0].n ?? 0;

test("thousands of changes made while nobody asks are in the first answer, and an unused desk looks at nothing", { timeout: 400_000 }, async (t) => {
  const [used, unused] = [await desk("used", "bluebird"), await desk("unused", "goldfinch")];
  assert.match(await used.search("bluebird"), /bluebird/);
  assert.match(await unused.search("goldfinch"), /goldfinch/);
  await unused.lastUsed(15);
  const many = Array.from({ length: 4000 }, (_, n) => [`desks/sam/log/${n % 2500}.md`, `# Log ${n}\n\n${"Some more words. ".repeat(40)}\n`]);
  for (const { at } of [used, unused]) push(at, [...many, ["desks/sam/newest.md", "# Newest\n\nnarwhal\n"]]);
  const [looks, before] = [unused.looks(), await counted()];
  await service.tick();
  assert.equal(unused.looks(), looks, "a desk nobody uses doesn't look");
  assert.equal(await counted(), before + 1, "each look is in what the month costs");
  // The alarm puts the rest in search.
  await indexed(service, used.id, 90_000);

  // Drop both one-minute caches. A failed refresh must answer from the job's index alone.
  await restart();
  const { answer } = service.github;
  let tried = false;
  service.github.answer = (...args) => {
    tried = true;
    return answer(...args);
  };
  service.github.state.down = true;
  const alone = await timed(used.search("narwhal"));
  service.github.state.down = false;
  service.github.answer = answer;
  assert.ok(tried, "the first search tried to refresh while GitHub was out of reach");
  const asked = await timed(unused.search("narwhal"));
  t.diagnostic(`4,001 commits behind: the first search took ${alone.ms} ms on a desk in use, and ${asked.ms} ms on one that only looks when asked`);
  assert.match(alone.text, /# Newest/);
  assert.doesNotMatch(alone.text, /still reading/);
  assert.ok(unused.looks() > looks, "the unused desk looks when asked");

  // The alarm of a desk this big looks too while it puts notes in search, so only the job's own looks count.
  const again = await counted();
  await service.tick();
  assert.equal(await counted(), again + 1, "once it is used again it looks by itself again");
  await service.tick();
  assert.equal(await counted(), again + 1, "but not every five minutes");
  assert.ok((await unused.next()) > 25);
});

test("a look that fails or is stopped is made again within ten minutes, not at once, and one that goes on failing as often as any other", { timeout: 200_000 }, async () => {
  const { at, looks, next, later, search } = await desk("flaky", "wagtail");
  assert.match(await search("wagtail"), /wagtail/);
  push(at, [["desks/sam/late.md", "# Late\n\nplatypus\n"]]);
  service.github.state.down = true;
  await service.tick();
  const soon = await next();
  assert.ok(soon > 5 && soon <= 10, `in ${soon} minutes`);
  service.github.state.down = false;
  await service.tick();
  assert.ok((await next()) <= 10);
  service.github.state.down = true;
  await later(10);
  await service.tick();
  assert.ok((await next()) > 25);
  service.github.state.down = false;
  await later(30);
  await service.tick();
  assert.ok((await next()) > 25);
  push(at, [["desks/sam/late.md", "# Late\n\nplatypus and echidna\n"]]);
  const before = looks();

  // Stopped while GitHub takes its time.
  await later(30);
  service.github.state.slow = { refs: 30_000 };
  const stopped = service.tick().catch(() => {});
  while (looks() === before) await pause(100);
  await restart();
  await stopped;
  assert.ok((await next()) <= 10);
  service.github.state.slow = {};
  await later(10);
  await service.tick();
  assert.ok((await next()) > 25);
  service.github.state.down = true;
  assert.match(await search("echidna"), /echidna/);
});

test("a search waits for the look before a save, not for the save to reach GitHub, and two searches share one look", { timeout: 200_000 }, async () => {
  const { at, looks, search, save } = await desk("busy", "nightjar");
  assert.match(await search("nightjar"), /nightjar/);
  await restart();
  service.github.state.slow = { refs: 300, "git-receive-pack": 10_000 };
  const saved = timed(save({ note: "list.md", add: "- milk" }));
  await pause(100);
  const found = await timed(search("nightjar"));
  assert.match(found.text, /nightjar/);
  assert.match((await saved).text, /^Saved/);
  assert.ok((await saved).ms > 10_000 && found.ms < 8_000, `the search took ${found.ms} ms, and the save ${(await saved).ms} ms`);

  await restart();
  push(at, [["desks/sam/new.md", "# New\n\nwhimbrel\n"]]);
  service.github.state.slow = { refs: 2_000 };
  const before = looks();
  for (const text of await Promise.all([search("whimbrel"), search("whimbrel")])) assert.match(text, /# New/);
  // It asks what is there, and once more as it takes that in.
  assert.equal(looks(), before + 2);
});

test("a search while a save that waited is on its way finds what changed on GitHub since", { timeout: 300_000 }, async (t) => {
  const { id, at, search, save } = await desk("waited", "sandpiper");
  assert.match(await search("sandpiper"), /sandpiper/);
  service.github.state.down = true;
  assert.match(await save({ note: "list.md", add: "- milk" }), /safely saved yet/);
  await restart();
  push(at, [["desks/sam/there.md", "# There\n\nturnstone\n"]]);
  service.github.state.slow = { "git-receive-pack": 10_000 };
  const pushing = Promise.withResolvers();
  service.github.state.pushed = () => pushing.resolve(true);
  t.after(() => { delete service.github.state.pushed; });
  service.github.state.down = false;
  const sent = retry(service, id);
  assert.ok(await Promise.race([pushing.promise, sent]), "the retry starts a push");
  const [found] = await Promise.all([timed(search("turnstone")), sent]);
  assert.match(found.text, /# There/);
  assert.ok(found.ms < 8_000, `it took ${found.ms} ms`);
});

// This was so before the job too.
test("what changed on GitHub during a slow look is found a minute after that look began", { timeout: 200_000 }, async () => {
  const { at, looks, search } = await desk("slow", "dotterel");
  assert.match(await search("dotterel"), /dotterel/);
  await restart();
  service.github.state.slow = { refs: 20_000 };
  const before = looks();
  const began = Date.now();
  const first = search("dotterel");
  while (looks() === before) await pause(100);
  await pause(1_000);
  push(at, [["desks/sam/during.md", "# During\n\naxolotl\n"]]);
  await first;
  service.github.state.slow = {};
  await pause(began + 68_000 - Date.now());
  assert.match(await search("axolotl"), /# During/);
});

test("a change on GitHub and a save that waits here both stay, with nobody asking", { timeout: 200_000 }, async () => {
  const { id, at, search, save } = await desk("both", "kingfisher");
  assert.match(await search("kingfisher"), /kingfisher/);
  service.github.state.down = true;
  assert.match(await save({ note: "list.md", add: "- milk" }), /safely saved yet/);
  push(at, [["desks/sam/list.md", "# List\n\n- tea\n- bread\n"]]);
  service.github.state.down = false;
  await service.tick();
  // Before the save's own next try, a minute after it.
  service.github.state.down = true;
  assert.match(await search("bread"), /- bread\n- milk/);
  service.github.state.down = false;
  await retry(service, id);
  assert.match(git(at, ["show", "main:desks/sam/list.md"]), /- tea\n- bread\n- milk/);
});
