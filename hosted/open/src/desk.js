// One person's desk: their notes, ready to search, and their whole Git repository, in one Durable Object. Every save is a commit, and it
// counts as saved once the desk's own repository in Cloudflare Artifacts has it too.
import { DurableObject } from "cloudflare:workers";
import git from "isomorphic-git";
import { openRepo } from "./repo.js";

// Rebuilding a desk from its repository fits a Worker's memory up to here; at 74 MB it didn't (measured 2026-12-23).
export const FULL = 50_000_000;
const FOLDER = "notes/";
const RETRY = 60_000;
const WHOLE = 5;
const LISTED = 100;
const REPLY = 60_000;

const versionOf = async (content) => (await git.hashBlob({ object: new TextEncoder().encode(content) })).oid.slice(0, 12);
const titleOf = (content) => /^#\s+(.+)$/m.exec(content)?.[1].trim() ?? content.trim().split("\n")[0].slice(0, 80);
const slugOf = (title) => title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "") || "note";
const today = () => new Date().toISOString().slice(0, 10);

export class Desk extends DurableObject {
  #line = Promise.resolve();
  #token = null;

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS facts (name TEXT PRIMARY KEY, value TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL, version TEXT NOT NULL)");
    this.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(title, body, content='notes', content_rowid='id', tokenize='porter unicode61')");
    this.repo = openRepo(this.sql);
    if (ctx.id.name && !this.#fact("name")) this.#fact("name", ctx.id.name);
  }

  /** Saves, changes or removes one note. Answers `{ state, ... }`: saved, waiting (kept here, not yet in the repository), same, stale, missing or full. */
  save(change) { return this.#next(() => this.#save(change)); }

  /** The notes that match `words` best, or the one called `note`, or a list of names when there is nothing to show. */
  async search({ words = "", note }) {
    await this.#next(() => this.#ready());
    const total = this.sql.exec("SELECT count(*) AS n FROM notes").one().n;
    if (note) {
      const found = this.#note(note);
      return found ? { state: "found", notes: [found], others: [], total } : { state: "missing", notes: [], others: this.#names(), total };
    }
    const terms = words.match(/[\p{L}\p{N}]+/gu)?.slice(0, 30) ?? [];
    const found = terms.length
      ? this.sql.exec("SELECT notes.name, notes.title, notes.body, notes.version FROM words JOIN notes ON notes.id = words.rowid WHERE words MATCH ? ORDER BY bm25(words, 4, 1) LIMIT 30", terms.map((term) => `"${term}"`).join(" OR ")).toArray()
      : [];
    let room = REPLY;
    const notes = found.filter(({ body }, at) => at < WHOLE && (at === 0 || (room -= body.length) > 0));
    if (notes.length) return { state: "found", notes, others: found.filter((one) => !notes.includes(one)).map(({ name, title }) => ({ name, title })), total };
    return { state: terms.length ? "nothing" : "listed", notes: [], others: this.#names(), total };
  }

  /** Sends what the repository doesn't have yet, again and again until it does. */
  async alarm() {
    await this.#next(async () => {
      await this.#ready();
      if (!(await this.#send())) await this.ctx.storage.setAlarm(Date.now() + 10 * RETRY);
    });
  }

  // One at a time: two chats saving together would otherwise build on the same commit and lose one of them.
  #next(work) {
    const turn = this.#line.then(work);
    this.#line = turn.catch(() => {});
    return turn;
  }

  #fact(name, value) {
    if (value === undefined) return this.sql.exec("SELECT value FROM facts WHERE name = ?", name).toArray()[0]?.value ?? null;
    this.sql.exec("INSERT OR REPLACE INTO facts VALUES (?, ?)", name, value);
  }

  #note = (name) => this.sql.exec("SELECT name, title, body, version FROM notes WHERE name = ?", name).toArray()[0];
  #names = () => this.sql.exec("SELECT name, title FROM notes ORDER BY id DESC LIMIT ?", LISTED).toArray();

  async #save({ title, text, note, version, forget }) {
    await this.#ready();
    const old = note && this.#note(note);
    if (note && !old) return { state: "missing", others: this.#names() };
    if (old && old.version !== version) return { state: "stale", note: old };
    if (!forget && this.sql.databaseSize >= FULL) return { state: "full" };

    let content = null;
    if (!forget) {
      const heading = title ?? old?.title;
      content = `${/^#\s/.test(text.trimStart()) || !heading ? text.trim() : `# ${heading.replace(/\s+/g, " ").trim()}\n\n${text.trim()}`}\n`;
      const same = this.sql.exec("SELECT name, version FROM notes WHERE version = ? AND body = ?", await versionOf(content), content).toArray()[0];
      if (same) return { state: this.#fact("sent") === (await this.repo.head()) ? "same" : "waiting", name: same.name, version: same.version };
    }
    const name = old?.name ?? this.#free(`${today().slice(0, 7)}/${slugOf(title ?? titleOf(text))}`);
    const commit = () => this.repo.commit([{ path: `${FOLDER}${name}.md`, content }], `${forget ? "Forget" : old ? "Change" : "Save"} ${name}`);
    const head = await commit().catch(async (error) => {
      if (!(await this.#mend(error))) throw error;
      return commit();
    });
    const saved = content && { name, title: titleOf(content), body: content, version: await versionOf(content) };
    this.ctx.storage.transactionSync(() => {
      this.#index(name, saved);
      this.#fact("indexed", head);
    });
    // Set first, so a restart in the middle of sending still sends it.
    await this.ctx.storage.setAlarm(Date.now() + RETRY);
    const sent = await this.#send();
    return { state: sent ? "saved" : "waiting", name, version: saved?.version, bytes: this.sql.databaseSize };
  }

  #free(name) {
    for (let at = 1; ; at += 1) {
      const free = at === 1 ? name : `${name}-${at}`;
      if (!this.#note(free)) return free;
    }
  }

  // `note` null takes it out of search.
  #index(name, note) {
    const old = this.sql.exec("SELECT id, title, body FROM notes WHERE name = ?", name).toArray()[0];
    if (old) {
      this.sql.exec("INSERT INTO words (words, rowid, title, body) VALUES ('delete', ?, ?, ?)", old.id, old.title, old.body);
      this.sql.exec("DELETE FROM notes WHERE id = ?", old.id);
    }
    if (!note) return;
    const { id } = this.sql.exec("INSERT INTO notes (name, title, body, version) VALUES (?, ?, ?, ?) RETURNING id", name, note.title, note.body, note.version).one();
    this.sql.exec("INSERT INTO words (rowid, title, body) VALUES (?, ?, ?)", id, note.title, note.body);
  }

  async #ready() {
    // A store with nothing in it is a new desk, or one that was lost: its repository says which. Failing to ask is an error, never "new".
    if (this.#fact("open") === null || (this.#fact("sent") !== null && !(await this.repo.head()))) await this.#restore();
    const head = await this.repo.head();
    if (head && this.#fact("indexed") !== head) await this.#reindex(head);
  }

  async #reindex(head) {
    const notes = [];
    for await (const { path, content } of this.repo.read()) if (path.startsWith(FOLDER)) notes.push({ name: path.slice(FOLDER.length, -3), title: titleOf(content), body: content, version: await versionOf(content) });
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO words (words) VALUES ('delete-all')");
      this.sql.exec("DELETE FROM notes");
      for (const note of notes) this.#index(note.name, note);
      this.#fact("indexed", head);
    });
  }

  // Takes a damaged store's objects from the repository again, when the repository has every commit. True when that was done.
  async #mend(error) {
    if (error?.code !== "NotFoundError" || this.#fact("sent") !== (await this.repo.head())) return false;
    await this.#restore();
    return true;
  }

  async #restore() {
    const remote = await this.#remote();
    this.repo.clear();
    await this.repo.init();
    const head = await this.repo.restore(remote);
    if (head) this.#fact("sent", head);
    this.#fact("open", "1");
  }

  // Where this desk's repository is and a key to it, both good for an hour. It is made when the desk is first used.
  async #remote() {
    if (this.#token?.until > Date.now()) return this.#token;
    const { ARTIFACTS } = this.env;
    const name = `desk-${this.#fact("name")}`;
    const open = () => ARTIFACTS.get(name);
    // Creating one that exists is refused, so an outage here can't start a desk's history again.
    const repo = await open().catch(async () => { await ARTIFACTS.create(name); return open(); });
    const [{ remote }, { plaintext }] = await Promise.all([repo.info(), repo.createToken("write", 3600)]);
    return (this.#token = { url: remote, token: plaintext, until: Date.now() + 3_000_000 });
  }

  // True when the repository has every commit.
  async #send() {
    const head = await this.repo.head();
    if (this.#fact("sent") !== head) {
      try {
        this.#fact("sent", await this.repo.push(await this.#remote(), { from: this.#fact("sent") }));
      } catch {
        this.#token = null;
        return false;
      }
    }
    await this.ctx.storage.deleteAlarm();
    return true;
  }
}
