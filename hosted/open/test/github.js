import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach } from "node:test";
import { browser, connect, person, startService } from "./service.js";

let service;
before(async () => { service = await startService({ entry: "test/alarm-worker.js" }); });
beforeEach(() => service.renew());
after(() => service?.close());

const git = (at, ...command) => execFileSync("git", ["-C", at, "-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...command], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
/** A browser on `who`'s account page. */
async function open(who) {
  const web = browser(service);
  service.ouro.person = who;
  return { web, page: await web.visit(`${service.url}/account`) };
}
/** Back from GitHub with `name` chosen, up to the question whether to move. */
async function choose(web, name) {
  const page = await web.visit(`${service.url}/github`);
  return page.html.includes(`Use ${name}`) ? web.press(page, `Use ${name}`) : page;
}
async function moved(name, notes = [{ title: "Spare key", text: "With Jo." }], unused = 0) {
  const who = person();
  const desk = await connect(service, who);
  for (const note of notes) assert.ok(!(await desk.save(note)).isError);
  const repository = service.github.make(name);
  const { web } = await open(who);
  // The days since Claude last opened it.
  if (unused) await service.rows(`UPDATE accounts SET last = '${new Date(Date.now() - unused * 86_400_000).toISOString().slice(0, 10)}'`);
  const done = await web.press(await choose(web, name), "Move it");
  assert.match(done.html, /Your desk is on GitHub now/);
  return { who, desk, repository, web, page: done };
}
/** Changes the repository the way someone would from their computer. */
function edit(t, { at }, change, ...push) {
  const copy = mkdtempSync(join(tmpdir(), "desk-hub-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  execFileSync("git", ["clone", "-q", at, copy], { stdio: "ignore" });
  change(copy);
  git(copy, "push", "-q", ...push, "origin", "main");
}
const add = (path, text) => (copy) => { mkdirSync(dirname(join(copy, path)), { recursive: true }); writeFileSync(join(copy, path), text); git(copy, "add", "."); git(copy, "commit", "-qm", "From my computer"); };

async function onGitHub(t, name, seed, options) {
  const desk = await connect(service, person());
  const [{ id }] = await service.rows("SELECT id FROM accounts ORDER BY rowid DESC LIMIT 1");
  const repository = service.github.make(name, options);
  if (seed) edit(t, repository, seed);
  await service.rows(`UPDATE accounts SET github = '${JSON.stringify({ installation: repository.installation, id: repository.id, name })}' WHERE id = '${id}'`);
  t.after(() => (service.github.state.down = false));
  return {
    desk, repository,
    show: (file) => git(repository.at, "show", `main:${file}`),
    inspect: (change) => service.stores((db) => {
      if (db.prepare("SELECT value FROM facts WHERE name = 'name'").get()?.value !== id) return false;
      change(db);
      return true;
    }),
    async alarms(times) {
      for (let i = 0; i < times; i++) assert.equal((await fetch(`${service.url}/__alarm/${id}`)).status, 204);
    },
  };
}

/** An old page still offers a move, but GitHub now allows only reads. */
async function staleMove(web, page, repository) {
  const { github } = service;
  const { answer } = github;
  const permissions = [];
  github.answer = (request, url, body, json, response) => {
    if (url.pathname.endsWith("/access_tokens") && JSON.parse(body).repository_ids.includes(repository.id)) {
      const { contents } = JSON.parse(body).permissions;
      permissions.push(contents);
      if (contents !== "read") return json({}, 403);
    }
    return answer(request, url, body, json, response);
  };
  try {
    const result = await web.press(page, "Keep it with us again");
    assert.deepEqual(permissions, ["read"]);
    assert.doesNotMatch(result.html, /can't reach|Choose it on GitHub/);
    return result;
  } finally {
    github.answer = answer;
  }
}

// GitHub says how big a repository is in KB. This one is as real as the rest, and says it is past what Desk can hold.
const BIG = { size: 9_000_000 };
/** A desk in a repository too big to hold: `many` notes, and 8 MB of other files. */
async function big(t, name, many, { size = BIG.size, files = 40, bytes = 200_000, server = service } = {}) {
  const who = person();
  const desk = await connect(server, who);
  const [{ id }] = await server.rows("SELECT id FROM accounts ORDER BY rowid DESC LIMIT 1");
  const repository = server.github.make(name, { size });
  const copy = mkdtempSync(join(tmpdir(), "desk-hub-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  git(copy, "init", "-q", "-b", "main");
  add("old.md", "# Old\n\nzebra\n")(copy);
  rmSync(join(copy, "old.md"));
  mkdirSync(join(copy, "files"));
  for (let n = 0; n < files; n += 1) writeFileSync(join(copy, `files/${n}.bin`), randomBytes(bytes));
  for (let n = 0; n < many; n += 1) {
    mkdirSync(join(copy, `track-${n % 30}/task-${n}`), { recursive: true });
    writeFileSync(join(copy, `track-${n % 30}/task-${n}/task.md`), `# Task ${n}\n\nword${n} everywhere\n`);
  }
  add("list.md", "# List\n\n- [ ] milk\n")(copy);
  git(copy, "push", "-q", repository.at, "main");
  await server.rows(`UPDATE accounts SET github = '${JSON.stringify({ installation: 7, id: repository.id, name })}' WHERE id = '${id}'`);
  Object.assign(server.github.state, { taken: [], sends: Infinity });
  t.after(() => (server.github.state.sends = Infinity));
  return { who, id, desk, repository };
}
/** Loses the folder `path`, as it is there, from the store of the one desk that has a note with `word`. The service must be stopped. */
const lose = (repository, word, path) => { const tree = git(repository.at, "rev-parse", `main:${path}`); service.damage(word, (db) => assert.equal(db.prepare("DELETE FROM files WHERE path = ?").run(`/git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`).changes, 1)); };
/** The same after a download that was stopped, so that once something changes on GitHub (`since`) all of it comes again and not just that folder. The service must be stopped. */
const loseAll = (repository, word, path) => {
  lose(repository, word, path);
  service.damage(word, (db) => db.exec("INSERT OR REPLACE INTO facts VALUES ('taking', '0')"));
};
const since = add("since.md", "# Since\n");
/** What a desk with a note with `word` says of itself. The service must be stopped. */
const factsOf = (word) => { let facts; service.damage(word, (db) => (facts = Object.fromEntries(db.prepare("SELECT name, value FROM facts").all().map(({ name, value }) => [name, value])))); return facts; };
const aDayLater = (word) => service.damage(word, (db) => assert.equal(db.prepare("UPDATE facts SET value = '0' WHERE name = 'whole_tried'").run().changes, 1));
const finds = async (desk, ...words) => { for (const word of words) assert.match((await desk.search({ words: word })).text, new RegExp(word), `${word} is found`); };

const downloaded = () => service.github.state.taken.reduce((sum, one) => sum + one, 0);

/** What `asked` answers, or an error when that takes longer than `seconds`. */
async function within(seconds, asked) {
  let timer;
  const deadline = new Promise((_, no) => { timer = setTimeout(no, seconds * 1000, new Error(`no answer in ${seconds} s`)); });
  try {
    return await Promise.race([asked, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export { service, git, open, choose, moved, edit, add, onGitHub, staleMove, BIG, big, lose, loseAll, since, factsOf, aDayLater, finds, downloaded, within };
