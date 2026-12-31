// A desk on GitHub takes in what changed there with nobody asking, while someone uses it, and stops when nobody does.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { startService } from "./service.js";

let service;
before(async () => { service = await startService({ entry: "test/catch-up-worker.js" }); });
after(() => service?.close());

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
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
  await service.rows(`INSERT INTO accounts (id, ours, created, last, name, github) VALUES ('${id}', 1, '2026-12-24', '2026-12-24', '${id}', '${JSON.stringify({ installation: repository.installation, id: repository.id, name: `ours/${id}` })}')`);
  await service.rows(`INSERT INTO links (code, account, name) VALUES ('${createHash("sha256").update(key).digest("hex")}', '${id}', 'sam')`);
  const call = async (name, args) => (await (await fetch(`${service.url}/mcp/${key}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result.content[0].text;
  return { at: repository.at, looks: () => service.github.state.looks.filter((name) => name === `ours/${id}`).length, search: (words) => call("desk_search", { words }), save: (args) => call("desk_save", args) };
}

test("thousands of changes made while nobody asks are in the first answer, and an unused desk looks at nothing", { timeout: 400_000 }, async (t) => {
  t.after(() => (service.github.state.down = false));
  const unused = await desk("unused", "goldfinch");
  assert.match(await unused.search("goldfinch"), /goldfinch/);
  // The first look by itself comes a minute after the first search.
  await pause(135_000);
  const before = unused.looks();
  assert.ok(before >= 4 && before <= 9, `it looked ${before} times in its two minutes of use: once when asked, and about every 10 s from the second minute on`);

  const used = await desk("used", "bluebird");
  assert.match(await used.search("bluebird"), /bluebird/);
  const many = Array.from({ length: 4000 }, (_, n) => [`desks/sam/log/${n % 2500}.md`, `# Log ${n}\n\n${"Some more words. ".repeat(40)}\n`]);
  for (const { at } of [used, unused]) push(at, [...many, ["desks/sam/newest.md", "# Newest\n\nnarwhal\n"]]);
  await pause(90_000);
  assert.equal(unused.looks(), before, "a desk nobody uses doesn't look");

  const timed = async (one) => { const began = Date.now(); const text = await one.search("narwhal"); return { text, ms: Date.now() - began }; };
  const asked = await timed(unused);
  // Out of reach, so that only what it took in by itself can answer.
  service.github.state.down = true;
  const alone = await timed(used);
  service.github.state.down = false;
  t.diagnostic(`4,001 commits behind: the first search took ${alone.ms} ms on a desk in use, and ${asked.ms} ms on one that only looks when asked`);
  assert.match(alone.text, /# Newest/);
  assert.doesNotMatch(alone.text, /still reading/);
  await pause(25_000);
  assert.ok(unused.looks() > before + 1, "once it is used again it looks by itself again");
});

test("a change on GitHub and a save that waits here both stay, with nobody asking", { timeout: 200_000 }, async (t) => {
  t.after(() => (service.github.state.down = false));
  const { at, search, save } = await desk("both", "kingfisher");
  assert.match(await search("kingfisher"), /kingfisher/);
  service.github.state.down = true;
  assert.match(await save({ note: "list.md", add: "- milk" }), /safely saved yet/);
  push(at, [["desks/sam/list.md", "# List\n\n- tea\n- bread\n"]]);
  service.github.state.down = false;
  await pause(75_000);
  assert.match(git(at, ["show", "main:desks/sam/list.md"]), /- tea\n- bread\n- milk/);
});
