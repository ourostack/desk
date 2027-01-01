import assert from "node:assert/strict";
import { test } from "node:test";
import { service, git, open, edit, add, big, loseAll, since, factsOf, aDayLater, finds, within } from "./github.js";

/** Stops each download as it begins and records whether it asked for only part. */
async function cutOff(desk, name, times) {
  const { github } = service;
  const { answer } = github;
  const downloads = [];
  let began;
  github.answer = (request, url, body, json, response) => {
    if (!url.pathname.startsWith(`/github/${name}.git/`) || !url.pathname.endsWith("/git-upload-pack") || !body.includes("command=fetch")) return answer(request, url, body, json, response);
    downloads.push(body.includes("filter blob:none"));
    began();
  };
  for (let stopped = 0; stopped < times; stopped += 1) {
    const begun = new Promise((resolve) => (began = resolve));
    const lost = desk.search({ words: "everywhere" }).catch(() => {});
    await begun;
    await service.stop();
    await lost;
    await service.start();
  }
  return { downloads, answer };
}

for (const [counter, limit] of [["taking", "5"], ["loading", "23"]]) test(`after ${limit} stops a repository gets a clear answer, and is tried again a day later`, { timeout: 200_000 }, async (t) => {
  const name = `sam/endless-${limit}`;
  const { id, desk } = await big(t, name, 20);
  const { downloads, answer } = await cutOff(desk, name, 1);
  await service.stop();
  const store = (change) => service.stores((db) => db.prepare("SELECT value FROM facts WHERE name = 'name'").get()?.value === id && change(db));
  store((db) => db.prepare("UPDATE facts SET value = ? WHERE name = ?").run(limit, counter).changes);
  await service.start();
  assert.match((await desk.search({ words: "everywhere" })).text, /too big[\s\S]*safe on GitHub[\s\S]*earlier versions[\s\S]*once a day/);
  assert.match((await desk.save({ title: "Hat", text: "Blue." })).text, /^Nothing was saved, because Desk can't open their repository on GitHub/);
  assert.equal(downloads.length, 1, "it isn't asked for again");

  service.github.answer = answer;
  await service.stop();
  // As if that was more than a day ago.
  store((db) => db.prepare("UPDATE facts SET value = '0' WHERE name = 'tried'").run().changes);
  await service.start();
  service.github.state.halfway = true;
  assert.match((await desk.search({ words: "everywhere" })).text, /couldn't look just now/);
  service.github.state.halfway = false;
  assert.match((await desk.search({ words: "everywhere" })).text, /once a day/);
  await service.stop();
  store((db) => db.prepare("UPDATE facts SET value = '0' WHERE name = 'tried'").run().changes);
  await service.start();
  assert.match((await desk.search({ words: "everywhere" })).text, /everywhere/);
});

test("twenty stops before the first byte lead to a partial load, but an ordinary download failure doesn't count", { timeout: 200_000 }, async (t) => {
  const name = "sam/interrupted";
  const { id, desk } = await big(t, name, 3, { size: 1000, files: 1 });
  service.github.answer = (await cutOff(desk, name, 1)).answer;
  await service.stop();
  service.stores((db) => {
    if (db.prepare("SELECT value FROM facts WHERE name = 'name'").get()?.value !== id) return false;
    assert.equal(db.prepare("SELECT value FROM facts WHERE name = 'taking'").get().value, "0");
    assert.equal(db.prepare("UPDATE facts SET value = '19' WHERE name = 'loading' AND value = '1'").run().changes, 1);
    return true;
  });
  await service.start();
  // A refusal is an answer, not another stop.
  service.github.state.halfway = true;
  assert.ok((await desk.search({ words: "everywhere" })).isError);
  service.github.state.halfway = false;
  const { downloads, answer } = await cutOff(desk, name, 1);
  assert.deepEqual(downloads, [false], "the twentieth try still asked for everything");
  service.github.answer = answer;
  assert.match((await desk.save({ title: "After", text: "A rock hyrax." })).text, /^Saved\./);
  await service.stop();
  const facts = factsOf("rock hyrax");
  assert.equal(facts.loading, null);
  assert.ok(facts.part);
  await service.start();
});

test("a few early stops leave a desk whole and two late stops leave it in part only until a whole load works", { timeout: 200_000 }, async (t) => {
  const { who, desk, repository } = await big(t, "sam/twice", 20, { size: 1000, files: 1 });
  service.github.answer = (await cutOff(desk, "sam/twice", 6)).answer;
  edit(t, repository, (copy) => { for (let n = 0; n < 28; n += 1) add("log.txt", `${"some words more ".repeat(125_000)}${n}\n`)(copy); });
  assert.match((await desk.save({ title: "First", text: "A potoroo." })).text, /^Saved\./);
  await finds(desk, "word7", "potoroo");
  await service.stop();
  assert.equal(factsOf("potoroo").part ?? null, null);
  loseAll(repository, "potoroo", "track-7/task-7");
  edit(t, repository, since);
  service.damage("potoroo", (db) => db.exec("UPDATE facts SET value = '2' WHERE name = 'taking'"));
  await service.start();
  assert.match((await desk.save({ note: "track-7/task-7/task.md", add: "- a lynx" })).text, /^Saved\./);
  await finds(desk, "word7", "potoroo", "lynx");
  await service.stop();
  assert.ok(Number(factsOf("potoroo").part) > 0);
  aDayLater("potoroo");
  await service.start();
  // Don't make a save wait for the whole history. An ordinary update mustn't reset the day's clock either.
  edit(t, repository, add("latest.md", "# Latest\n\nAlpaca.\n"));
  assert.match((await desk.save({ title: "More", text: "A pika." })).text, /^Saved\./);
  await service.stop();
  assert.ok(factsOf("potoroo").part);
  await service.start();
  service.github.state.halfway = true;
  const { web, page: partial } = await open(who);
  assert.match(partial.html, /only part of it here/);
  assert.doesNotMatch(partial.html, /can't save there|Keep it with us again/);
  service.github.state.halfway = false;
  assert.doesNotMatch((await web.visit(`${service.url}/account`)).html, /Keep it with us again/);
  await service.stop();
  aDayLater("potoroo");
  await service.start();
  assert.match((await desk.search({ note: "track-1/task-1/task.md" })).text, /^last changed: .* by Sam$/m);
  await finds(desk, "potoroo", "lynx", "pika", "Alpaca");
  const page = await web.visit(`${service.url}/account`);
  assert.match((await web.press(page, "Keep it with us again")).html, /We keep your desk again/);
  await finds(desk, "potoroo", "lynx", "pika", "Alpaca");
});

test("a stalled daily history download holds up no search, and a save interrupts it and lands once on the partial desk", { timeout: 60_000 }, async (t) => {
  const { desk, repository } = await big(t, "sam/stalled-history", 2, { files: 0 });
  assert.match((await desk.save({ title: "Start", text: "A tamandua." })).text, /^Saved\./);
  await service.stop();
  repository.size = 1000;
  aDayLater("tamandua");
  await service.start();
  const { answer } = service.github;
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => { release.resolve(); service.github.answer = answer; });
  service.github.answer = async (request, url, body, ...rest) => {
    if (url.pathname.endsWith("/git-upload-pack") && body.includes("command=fetch") && !body.includes("filter")) {
      began.resolve();
      await release.promise;
    }
    return answer(request, url, body, ...rest);
  };
  const search = desk.search({ words: "tamandua" });
  await within(10, began.promise);
  assert.match((await within(10, search)).text, /# Start/, "a search doesn't wait for the history");
  const saved = await within(10, desk.save({ title: "Now", text: "A mara." }));
  assert.match(saved.text, /^Saved\./);
  assert.match((await within(10, search)).text, /tamandua/);
  release.resolve();
  assert.equal(git(repository.at, "log", "--format=%s", "main").split("\n").filter((one) => /\/now$/.test(one)).length, 1);
  await finds(desk, "tamandua", "mara");
});

test("a desk that unpacks to more than we could hold since it was loaded doesn't move back to us", { timeout: 200_000 }, async (t) => {
  const { who, desk, repository } = await big(t, "sam/grown-since", 5, { size: 1000, files: 1 });
  assert.match((await desk.save({ title: "First", text: "A wombat." })).text, /^Saved\./);
  for (const from of [0, 30]) {
    edit(t, repository, (copy) => { const log = "some words more ".repeat(125_000); for (let n = from; n < from + 30; n += 1) add("log.txt", `${log}${n}\n`)(copy); });
    assert.match((await desk.save({ note: "list.md", add: `- [ ] ${from}` })).text, /^Saved\./);
  }
  const { web, page } = await open(who);
  assert.match((await web.press(page, "Keep it with us again")).html, /Nothing moved[\s\S]*only part of your desk here/);
  assert.match((await desk.save({ title: "Stayed", text: "An ibis." })).text, /^Saved\./);
  assert.match(git(repository.at, "log", "-1", "--format=%s", "main"), /stayed/i);
  await service.stop();
  aDayLater("wombat");
  await service.start();
  await finds(desk, "wombat", "ibis");
  assert.doesNotMatch((await web.visit(`${service.url}/account`)).html, /Keep it with us again/);
  await service.stop();
  assert.ok(Number(factsOf("wombat").whole_tried) > Date.now() + 20 * 86_400_000, "all of it was too much, so it isn't tried again tomorrow");
  await service.start();
  // Only the current files are kept on GitHub now, without the long history.
  edit(t, repository, (copy) => {
    git(copy, "checkout", "-q", "--orphan", "shorter");
    git(copy, "commit", "-qm", "Start again");
    git(copy, "branch", "-M", "main");
  }, "--force");
  assert.match((await desk.save({ title: "Today", text: "A binturong." })).text, /^Saved\./);
  assert.doesNotMatch((await web.visit(`${service.url}/account`)).html, /Keep it with us again/);
  await service.stop();
  aDayLater("wombat");
  await service.start();
  const smaller = await web.visit(`${service.url}/account`);
  assert.match((await web.press(smaller, "Keep it with us again")).html, /We keep your desk again/);
  await finds(desk, "wombat", "ibis", "binturong");
});
