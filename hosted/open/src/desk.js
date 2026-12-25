// One person's desk: their notes, ready to search, and their whole Git repository, in one Durable Object. Every save is a commit, and it
// counts as saved once the desk's own repository has it too: in Cloudflare Artifacts, or on GitHub if they moved it there.
import { DurableObject } from "cloudflare:workers";
import git from "isomorphic-git";
import { githubRemote } from "./github.js";
import { changed, contentOf, marked, marksOf, statusOf, titleOf, undone } from "./notes.js";
import { FULL, MAIN, openRepo } from "./repo.js";
import { zip } from "./zip.js";

// Where new notes go in a place. A note there is called what follows this, without .md; any other Markdown file is called by its path in the place.
const FOLDER = "notes/";
// A desk can hold several places, each a folder `root` that ends in "/". "" is the whole desk. Notes are kept by their whole path.
const pathOf = (name, root = "") => root + (name.endsWith(".md") ? name : `${FOLDER}${name}.md`);
const nameOf = (path, root = "") => { const short = path.slice(root.length + FOLDER.length, -3); return pathOf(short, root) === path ? short : path.slice(root.length); };
// In every query, so that nothing outside the place it is asked about is found, counted or named. ?1 is the root.
const HERE = "substr(notes.name, 1, length(?1)) = ?1";
// ?2 is a status, or "" for every note. What waits is still open.
const WANTED = "(?2 = '' OR notes.status = ?2 OR (?2 = 'open' AND notes.status = 'waiting'))";
// Two files in one of these can stand for each other. In different ones they can't, because different people see them.
const placeOf = (path) => /^(desks\/[^/]*|[^/]*)\//.exec(path)?.[1];
// Raised when what `#reindex` makes of a repository changes, so that every desk is indexed again.
const INDEX = "4";
const RETRY = 60_000;
const TRIES = 8;
// How long the same small change, asked for again, is taken for one whose answer was lost.
const REPEAT = 10 * RETRY;
const WHOLE = 5;
const LISTED = 100;
// Someone's own note of how they like things. The Desk plugin reads the same one.
const LIKES = "AGENTS.md";
// All of it goes with every search, so it can hold only so much.
const LIKED = 4000;
// Where the Desk plugin leaves notes for someone, in their own part.
const INBOX = "_inbox/";
const TOLD = 5;
const REPLY = 60_000;
// Characters. Claude can save less than half of this in one note, but on GitHub they can put a file of any size there.
const LONGEST = 1_000_000;
/** The version of a note longer than that. It is listed with a line saying where to read it, and can only be forgotten here. */
export const TOO_LONG = "too-long";
const COPYING = 30 * RETRY;

const blobOf = async (content) => (await git.hashBlob({ object: new TextEncoder().encode(content) })).oid;
const versionOf = async (content) => (await blobOf(content)).slice(0, 12);
const slugOf = (title) => title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "").normalize("NFC") || "note";
const month = () => new Date().toISOString().slice(0, 7);

// Writing without spaces between its words is indexed as one long word, so it is matched by its pairs of letters.
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
const pairsOf = (terms) => terms.filter((term) => UNSPACED.test(term)).flatMap((term) => { const letters = [...term]; return letters.length < 3 ? [term] : letters.slice(1).map((letter, at) => letters[at] + letter); }).slice(0, 30);

// Cloudflare says a repository isn't there. Any other failure says nothing about it.
const gone = (error) => /\bNOT_FOUND\b/.test(`${error?.code} ${error?.message}`);

export class Desk extends DurableObject {
  #line = Promise.resolve();
  #token = null;
  #copies = 0;
  #copied = 0;
  #looked = 0;

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.#start();
    if (ctx.id.name && !this.#fact("name")) this.#fact("name", ctx.id.name);
  }

  #start() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS facts (name TEXT PRIMARY KEY, value TEXT)");
    if (this.#fact("index") !== INDEX) {
      this.sql.exec("DROP TABLE IF EXISTS words");
      this.sql.exec("DROP TABLE IF EXISTS notes");
      this.sql.exec("UPDATE facts SET value = '' WHERE name = 'indexed'");
      this.#fact("index", INDEX);
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL, version TEXT NOT NULL, status TEXT, marks TEXT NOT NULL DEFAULT '{}')");
    this.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(title, body, content='notes', content_rowid='id', tokenize='porter unicode61')");
    // Notes the repository didn't have when this store took what is there, until they are committed on top.
    this.sql.exec("CREATE TABLE IF NOT EXISTS carried (path TEXT PRIMARY KEY, was TEXT, content TEXT)");
    // Every change until the repository has it, and small ones for a while after. `change` is null for a whole note.
    this.sql.exec("CREATE TABLE IF NOT EXISTS changes (id INTEGER PRIMARY KEY, path TEXT NOT NULL, who TEXT, name TEXT, change TEXT, at INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0)");
    // Who changed each note last, and when, from the commits up to `credited`.
    this.sql.exec("CREATE TABLE IF NOT EXISTS saved (path TEXT PRIMARY KEY, name TEXT, at INTEGER NOT NULL)");
    this.#back();
    this.repo = openRepo(this.sql);
  }

  #has = (table) => this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length;

  // What the version after this one (#3374) left halfway, in the shape this one finishes: notes it hadn't put in search yet, and in #handedBack the saves it hadn't made again yet.
  #back() {
    // A newer version holds only part of this desk. It is left as it is until that version is back.
    if (this.#fact("part")) return;
    this.ctx.storage.transactionSync(() => {
      // When it wasn't putting them on top yet, its own commits still have them all.
      if (this.#fact("open") !== "carry") this.sql.exec("DROP TABLE IF EXISTS again");
      if (this.#has("due")) {
        if (this.sql.exec("SELECT 1 FROM due LIMIT 1").toArray().length) this.#fact("indexed", "");
        this.sql.exec("DROP TABLE due");
      }
    });
  }

  async #handedBack() {
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('changes') WHERE name = 'made'").toArray().length) return;
    // The repository can have some of them already, from a push whose answer was lost. The later version kept which commit each became.
    const landed = [];
    for (const { made } of this.sql.exec("SELECT DISTINCT made FROM changes WHERE sent = 0 AND made IS NOT NULL").toArray()) if (await this.repo.has(made)) landed.push(made);
    const again = this.#has("again");
    this.ctx.storage.transactionSync(() => {
      for (const oid of landed) {
        const paths = this.sql.exec("SELECT DISTINCT path FROM changes WHERE made = ? AND sent = 0", oid).toArray();
        this.sql.exec("UPDATE changes SET sent = 1 WHERE made = ?", oid);
        for (const { path } of paths) this.sql.exec("DELETE FROM carried WHERE path = ?1 AND NOT EXISTS (SELECT 1 FROM changes WHERE path = ?1 AND sent = 0)", path);
        if (again) this.sql.exec("DELETE FROM again WHERE oid = ?", oid);
      }
      if (!again) return;
      // Those it had made again already are only waiting to be sent.
      this.sql.exec("UPDATE changes SET sent = 1 WHERE sent = 0 AND path IN (SELECT path FROM again) AND NOT EXISTS (SELECT 1 FROM again WHERE again.path = changes.path AND again.oid = changes.made)");
      const last = this.sql.exec("SELECT oid FROM again ORDER BY id DESC LIMIT 1").toArray()[0];
      for (const { path } of this.sql.exec("SELECT DISTINCT path FROM again").toArray()) {
        const [first, ...later] = this.sql.exec("SELECT oid, was, content, change FROM again WHERE path = ? ORDER BY id", path).toArray();
        let { was, content } = first;
        // The oldest can already have been made to the repository's text, so the ones after it are made to that too, and it isn't made twice.
        const made = !first.change && this.sql.exec("SELECT 1 FROM changes WHERE made = ? AND path = ? AND change IS NOT NULL", first.oid, path).toArray().length;
        if (made && later.length) this.sql.exec("UPDATE changes SET sent = 1 WHERE made = ? AND path = ?", first.oid, path);
        for (const one of later) {
          const next = one.change && content !== null ? changed(content, JSON.parse(one.change)) : null;
          // A whole note wasn't written to that text, so it is kept beside it.
          if (next === null && made) was = "";
          content = next ?? one.content;
        }
        this.sql.exec("INSERT OR REPLACE INTO carried VALUES (?, ?, ?)", path, was, content);
      }
      if (last) this.#fact("ours", last.oid);
      this.sql.exec("DROP TABLE again");
    });
  }

  /** Saves, changes or removes one note. `known` is the last commit the account was told of, which shows a store that was put back to an earlier day. Answers `{ state, ... }`: saved, waiting (kept here, not yet in the repository), same, again (this small change was made a moment ago), stale, unclear (the piece to replace isn't there exactly once), missing, long, wordy (more than a search can say of how they like things) or full. `shared` says other people write there, so Desk puts who said it in the note. */
  save(change) { return this.#next(() => this.#save(change)); }

  /** The notes that match `words` best, or the one called `note`, or a list of names when there is nothing to show. `unsent` says the repository doesn't have the newest change yet. `told` is what was left for `me` there and isn't done, and `likes`, only from a place of their own, how they like things. */
  async search({ words = "", note, status = "", known, root = "", shared, me }) {
    // A save that is being sent doesn't hold this up.
    if (this.#fact("open") !== "1" || this.#fact("indexed") !== (await this.repo.head()) || (known && !this.#fact("github") && !(await this.repo.has(known)))) await this.#next(() => this.#ready(known));
    if (this.#fact("github") && Date.now() - this.#looked > RETRY) await this.#next(() => this.#look());
    const long = this.sql.exec(`SELECT name, title FROM notes WHERE ${HERE} AND version = ?2 LIMIT 10`, root, TOO_LONG).toArray().map(this.#shown(root));
    return { ...this.#find(words.normalize("NFC"), note?.normalize("NFC"), root, status), long, ...this.#forThem(root, shared, me), unsent: this.#fact("sent") !== this.#fact("indexed") };
  }

  #forThem(root, shared, me = null) {
    const [whose, who] = shared ? ["lower(json_extract(marks, '$.for')) = lower(?2)", me] : ["substr(name, 1, length(?2)) = ?2", root + INBOX];
    const told = this.sql.exec(`SELECT name, title, status, marks FROM notes WHERE ${HERE} AND ${whose} AND status IS NOT 'done' ORDER BY id LIMIT ?3`, root, who, TOLD).toArray().map(this.#shown(root));
    const likes = shared ? undefined : this.#note(root + LIKES)?.body.trim();
    return { told, ...(likes && { likes: likes.slice(0, LIKED), more: likes.length > LIKED }) };
  }

  #find(words, note, root, status) {
    const total = this.sql.exec(`SELECT count(*) AS n FROM notes WHERE ${HERE} AND ${WANTED}`, root, status).one().n;
    if (note) {
      const found = this.#note(pathOf(note, root));
      return found ? { state: "found", notes: [this.#shown(root)(found)], others: [], total } : { state: "missing", notes: [], others: this.#names(root, status), total };
    }
    const terms = words.match(/[\p{L}\p{N}]+/gu)?.slice(0, 30) ?? [];
    let found = terms.length
      ? this.sql.exec(`SELECT notes.name, notes.title, notes.body, notes.version, notes.status, notes.marks FROM words JOIN notes ON notes.id = words.rowid WHERE words MATCH ?3 AND ${HERE} AND ${WANTED} ORDER BY bm25(words, 4, 1) LIMIT 30`, root, status, terms.map((term) => `"${term}"`).join(" OR ")).toArray()
      : [];
    const pairs = pairsOf(terms);
    if (pairs.length) {
      const names = new Set(found.map(({ name }) => name));
      found = [...found, ...this.sql.exec(`SELECT name, title, body, version, status, marks, ${pairs.map((_, at) => `(instr(body, ?${at + 3}) > 0)`).join(" + ")} AS hits FROM notes WHERE ${HERE} AND ${WANTED} AND hits > 0 ORDER BY hits DESC, id DESC LIMIT 30`, root, status, ...pairs).toArray().filter(({ name }) => !names.has(name))];
    }
    found = found.map(this.#shown(root));
    let room = REPLY;
    const notes = found.filter(({ body }, at) => at < WHOLE && ((room -= body.length) > 0 || at === 0));
    if (notes.length) return { state: "found", notes, others: found.filter((one) => !notes.includes(one)).map(({ body, version, ...one }) => one), total };
    return { state: terms.length ? "nothing" : "listed", notes: [], others: this.#names(root, status), total };
  }

  /** A zip of every note, and of the repository with all its history. */
  copy({ known }) {
    return this.#next(async () => {
      await this.#ready(known);
      const head = await this.repo.head();
      this.#copies += 1;
      this.#copied = Date.now();
      return zip(this.#files(head), () => { this.#copies -= 1; });
    });
  }

  // All of it as it was at the commit `head`, whatever is saved meanwhile.
  async *#files(head) {
    yield ["Desk/Read me.txt", `Your notes are in the notes folder. Any app that opens text files can read them.\n${head ? "\nhistory.git is a Git repository with every version of them. To open it: git clone history.git\n" : ""}`];
    if (!head) return;
    // Listed before anything is read, so whatever goes missing from here on is noticed.
    const history = this.repo.folder(head);
    for (const [path, oid] of await this.repo.files(head)) yield [`Desk/${path}`, await this.repo.read(oid)];
    for (const [path, read] of history) yield [`Desk/history.git/${path}`, read()];
  }

  /** Whether one of someone's GitHub repositories can take this desk: an empty one that no other desk is in, the one it is in, or one with nothing but this desk in it, as after a move that stopped halfway. */
  fits(github) {
    return this.#next(async () => {
      await this.#ready();
      return this.#isIn(github) || this.#fits(github, await githubRemote(this.env, github));
    });
  }

  #isIn = ({ id }) => JSON.parse(this.#fact("github"))?.id === id;

  async #fits({ id }, remote) {
    if (await this.env.DB.prepare("SELECT 1 FROM accounts WHERE json_extract(github, '$.id') = ? AND id <> ?").bind(id, this.#fact("name")).first()) return false;
    for (const [ref, commit] of await this.repo.refs(remote)) if (ref !== MAIN || !(await this.repo.has(commit))) return false;
    return true;
  }

  /** Whether its repository can be read and takes what it doesn't have yet. */
  reachable() {
    return this.#next(async () => {
      await this.#ready();
      return (await this.#look()) && this.#send();
    });
  }

  /** Keeps the desk in the repository `github` from now on, or with us again when that is null. All of it is there before anything changes. Answers `{ read }`, which is false when the old repository couldn't be read for what changed there, or false when the new one has something else in it. */
  move(github) {
    return this.#next(async () => {
      await this.#ready();
      // Desk was taken off their repository and put back on it.
      const same = github && this.#isIn(github);
      // Anything only the old repository has comes too. Ours is erased afterwards, so it has to be read; theirs stays, so it may be out of reach.
      const read = same || (await this.#look());
      if (!same) {
        if (!read && !this.#fact("github")) throw new Error("Our repository can't be read");
        // Whichever way this ends, the alarm reads where the desk is, and erases ours if it is on GitHub.
        this.#fact("left", "1");
        await this.ctx.storage.setAlarm(Date.now() + RETRY);
        const remote = github ? await githubRemote(this.env, github) : await this.#artifacts();
        if (github && !(await this.#fits(github, remote))) return false;
        const head = await this.repo.push(remote);
        if (head !== this.#fact("indexed")) throw new Error("The desk's history isn't what its notes say");
        if (head && (await this.repo.refs(remote)).get(MAIN) !== head) throw new Error("The repository has something else");
      }
      this.#token = null;
      await this.env.DB.prepare("UPDATE accounts SET github = ?, sent = ? WHERE id = ?").bind(github && JSON.stringify(github), await this.repo.head(), this.#fact("name")).run();
      await this.#look();
      return { read };
    });
  }

  /** Erases the desk and its repository for good, but never one on GitHub, which is theirs. Safe to call again. */
  erase() {
    return this.#next(async () => {
      // Someone may have pressed Download just before Delete. One that stalls holds this up for half an hour at most.
      if (this.#copies && Date.now() - this.#copied < COPYING) throw new Error("A copy is still being downloaded");
      const name = this.#fact("name");
      // First, so nothing still on its way here can make the repository again.
      this.#fact("erased", "1");
      await this.#drop();
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.#start();
      this.#fact("name", name);
      this.#fact("erased", "1");
    });
  }

  // It answers false when there was nothing to delete, as for a space nobody wrote in. Anything still there is tried again.
  async #drop() {
    const name = `desk-${this.#fact("name")}`;
    if (!(await this.env.ARTIFACTS.delete(name)) && (await this.env.ARTIFACTS.get(name).then(() => true, (error) => { if (gone(error)) return false; throw error; }))) throw new Error("The repository is still there");
  }

  /** Sends what the repository doesn't have yet, again and again until it does. */
  async alarm() {
    await this.#next(async () => {
      if (this.#fact("erased")) return;
      // Set before trying, so that no failure ends the tries; #send clears it once everything is sent.
      await this.ctx.storage.setAlarm(Date.now() + 10 * RETRY);
      if (this.#fact("part")) return;
      await this.#ready();
      if (this.#fact("left")) {
        await this.#remote();
        if (this.#fact("github")) await this.#drop();
        this.#fact("left", null);
      }
      await this.#send();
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

  #shown = (root) => (note) => ({ ...note, marks: JSON.parse(note.marks ?? "{}"), name: nameOf(note.name, root), saved: this.sql.exec("SELECT name AS who, at FROM saved WHERE path = ?", note.name).toArray()[0] });
  #note = (path) => this.sql.exec("SELECT name, title, body, version, marks FROM notes WHERE name = ?", path).toArray()[0];
  #names = (root, status = "") => this.sql.exec(`SELECT name, title, status, marks FROM notes WHERE ${HERE} AND ${WANTED} ORDER BY id DESC LIMIT ?3`, root, status, LISTED).toArray().map(this.#shown(root));

  async #save({ title, text, note, version, forget, find, add, marks = {}, folder, who = null, by = null, known, root = "", shared }) {
    await this.#ready(known);
    if (this.#fact("github")) {
      await this.#look();
      await this.#ready();
    }
    let old = note && this.#note(pathOf(note.normalize("NFC"), root));
    // The first thing they say about how they like things starts that note, as a small change like the ones after it.
    const first = !old && !shared && add && note === LIKES;
    if (first) old = { name: root + LIKES, body: "# How I like things\n" };
    if (note && !old) return { state: "missing", others: this.#names(root) };
    if (old?.version === TOO_LONG && !forget) return { state: "long" };
    // One piece, more at the end or a status needs no version, because it is made to the note as it is now.
    const small = old && !forget && (find || text === undefined) ? { find, text, add, ...marks } : null;
    const change = small && JSON.stringify(small);
    let content = null;
    if (small) {
      const lately = this.sql.exec("SELECT 1 FROM changes WHERE path = ? AND who IS ? AND change = ? AND at > ?", old.name, who, change, Date.now() - REPEAT).toArray().length;
      const left = lately ? undone(old.body, small) : small;
      if (lately && !Object.keys(left).length) return { state: this.#fact("sent") === (await this.repo.head()) ? "again" : "waiting", name: nameOf(old.name, root), version: old.version };
      content = changed(old.body, left);
      if (content === null) return { state: "unclear", note: this.#shown(root)(old) };
    } else if (!forget) content = contentOf(text, title, old, marks);
    // Who said it is Desk's to write: the one who made the note, whatever its text says and whoever changes it later.
    if (content && shared) content = marked(content, { by: (old ? marksOf(old.body).by : by) ?? "" });
    if (small && !shared && old.name === root + LIKES && content.length > Math.max(LIKED, old.body.length)) return { state: "wordy", note: this.#shown(root)(old), most: LIKED };
    if (content?.length > LONGEST) return { state: "long" };
    // First, because whoever never got the answer to a save asks again with the version from before it.
    const same = content && (old ? old.body === content && old : this.sql.exec(`SELECT name, version FROM notes WHERE ${HERE} AND version = ?2 AND body = ?3`, root, await versionOf(content), content).toArray()[0]);
    if (same) return { state: this.#fact("sent") === (await this.repo.head()) ? "same" : "waiting", name: nameOf(same.name, root), version: same.version };
    if (old && !small && old.version !== version) return { state: "stale", note: this.#shown(root)(old) };
    if (!forget && this.sql.databaseSize >= FULL) return { state: "full" };

    const path = old?.name ?? `${this.#free(`${root}${folder ? `${folder}/` : `${FOLDER}${month()}/`}${slugOf(title ?? titleOf(text))}`, (one) => this.#note(`${one}.md`))}.md`;
    // Set before the commit, so a restart at any point after it still sends it.
    await this.ctx.storage.setAlarm(Date.now() + RETRY);
    const commit = () => this.repo.commit([{ path, content }], `${forget ? "Forget" : old ? "Change" : "Save"} ${nameOf(path)}`, { name: by });
    const head = await commit().catch(async (error) => {
      if (!(await this.#mend(error))) throw error;
      return commit();
    });
    const saved = content && { title: titleOf(content), body: content, version: await versionOf(content) };
    this.ctx.storage.transactionSync(() => {
      this.#index(path, saved);
      this.sql.exec("DELETE FROM changes WHERE sent = 1 AND at < ?", Date.now() - REPEAT);
      this.sql.exec("INSERT INTO changes (path, who, name, change, at) VALUES (?, ?, ?, ?, ?)", path, who, by, change, Date.now());
      this.#credit(path, by, Date.now());
      this.#fact("credited", head);
      this.#fact("indexed", head);
    });
    const sent = await this.#send();
    // The repository had a newer one, which stays until they have seen it.
    if (forget && this.#note(path)) return { state: "stale", note: this.#shown(root)(this.#note(path)) };
    // Joining a repository that had moved on can have given the note another name, or made a small change to newer text.
    const exact = saved && this.sql.exec(`SELECT name, version FROM notes WHERE ${HERE} AND version = ?2 AND body = ?3 ORDER BY name = ?4 DESC`, root, saved.version, content, path).toArray()[0];
    const kept = exact ?? (small && this.#note(path));
    return { state: sent ? "saved" : "waiting", name: nameOf(kept?.name ?? path, root), version: kept?.version ?? saved?.version, was: old && statusOf(old.body), whom: content && marksOf(content).for, bytes: this.sql.databaseSize, commit: this.#fact("sent") };
  }

  #credit = (path, name, at) => this.sql.exec("INSERT OR REPLACE INTO saved VALUES (?, ?, ?)", path, name, at);

  #free(name, taken) {
    for (let at = 1; ; at += 1) {
      const free = at === 1 ? name : `${name}-${at}`;
      if (!taken(free)) return free;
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
    const { id } = this.sql.exec("INSERT INTO notes (name, title, body, version, status, marks) VALUES (?, ?, ?, ?, ?, ?) RETURNING id", name, note.title, note.body, note.version, statusOf(note.body), JSON.stringify(marksOf(note.body))).one();
    this.sql.exec("INSERT INTO words (rowid, title, body) VALUES (?, ?, ?)", id, note.title, note.body);
  }

  async #ready(known) {
    if (this.#fact("erased")) throw new Error("This desk was erased");
    if (this.#fact("part")) throw new Error("This version can't open a desk that is held in part");
    // A store with nothing in it is a new desk, or one that was lost: its repository says which. Failing to ask is an error, never "new".
    if (this.#fact("open") === null || (this.#fact("sent") !== null && !(await this.repo.head()))) await this.#restore();
    if (known && !this.#fact("github") && !(await this.repo.has(known))) await (this.#fact("sent") === (await this.repo.head()) ? this.#restore() : this.#rejoin());
    const settled = async () => {
      if (this.#fact("open") === "carry") await this.#carry();
      const head = await this.repo.head();
      if (head && this.#fact("indexed") !== head) await this.#reindex(head);
    };
    // Something on GitHub that can't be taken in must not outlast its being put right there.
    await settled().catch(async (error) => {
      if (!this.#fact("github") || (await this.repo.refs(await this.#remote())).get(MAIN) === this.#fact("sent")) throw error;
      await this.#rejoin();
    });
  }

  // On GitHub they can change their notes from anywhere, so this takes what changed there. False when it can't be reached: the desk still works from here.
  async #look() {
    this.#looked = Date.now();
    try {
      const there = (await this.repo.refs(await this.#remote())).get(MAIN) ?? null;
      if (there === null) {
        // Emptied, so all of it goes there again.
        this.#fact("sent", null);
        if (await this.repo.head()) await this.ctx.storage.setAlarm(Date.now() + RETRY);
      } else if (there !== this.#fact("sent")) await this.#rejoin();
      return true;
    } catch (error) {
      console.error(error);
      this.#token = null;
      return false;
    }
  }

  async #reindex(head) {
    this.#fact("indexed", "");
    const there = await this.repo.files(head);
    const had = new Map(this.sql.exec("SELECT name, version FROM notes").toArray().map(({ name, version }) => [name, version]));
    for (const path of had.keys()) if (!there.has(path)) this.#index(path, null);
    // One at a time, so a large desk never sits in memory whole.
    for (const [path, oid] of there) {
      if (had.get(path) === oid.slice(0, 12)) continue;
      const body = await this.repo.read(oid);
      const [title, long] = [titleOf(body), body.length > LONGEST];
      this.#index(path, { title, body: long ? `# ${title}\n\nThis note is too long to read or change here. All of it is in the desk's repository, and in a copy downloaded from the account page.\n` : body, version: long ? TOO_LONG : oid.slice(0, 12) });
    }
    const seen = new Set();
    await this.repo.changes(this.#fact("credited"), (path, name, at) => {
      if (!seen.has(path)) this.#credit(path, name === "Desk" ? null : name, at);
      seen.add(path);
    });
    this.sql.exec("DELETE FROM saved WHERE path NOT IN (SELECT name FROM notes)");
    this.#fact("credited", head);
    this.#fact("indexed", head);
  }

  // Takes a damaged store's objects from the repository again, when the repository has every commit. True when that was done.
  async #mend(error) {
    if (error?.code !== "NotFoundError" || this.#fact("sent") !== (await this.repo.head())) return false;
    await this.#restore();
    return true;
  }

  // Takes everything from the repository, then puts `carried` on top. Until all of it is here nothing changes, so a download that fails costs nothing.
  async #restore(carried = [], ours = null, from = null) {
    // One that was stopped can have left what is no longer there, so the next one takes everything and clears it away.
    if (this.#fact("taking")) from = null;
    this.#fact("taking", "1");
    const { head, take } = await this.repo.restore(await this.#remote(), from);
    if (!head && (await this.repo.head())) throw new Error("The repository is empty and this desk isn't");
    await this.repo.init();
    this.#fact("ours", ours);
    this.ctx.storage.transactionSync(() => {
      take();
      this.#fact("taking", null);
      if (head) this.#fact("sent", head);
      for (const { path, was, content } of carried) this.sql.exec("INSERT OR REPLACE INTO carried VALUES (?, ?, ?)", path, was, content);
      this.#fact("open", "carry");
    });
    await this.#carry();
  }

  // The repository has commits this store doesn't, as after the store was put back to an earlier day. Takes the repository's, with the notes only this store has on top.
  async #rejoin() {
    const ours = await this.repo.head();
    const [before, now] = [await this.repo.files(this.#fact("sent")), await this.repo.files(ours)];
    const carried = [];
    for (const path of new Set([...before.keys(), ...now.keys()])) {
      const [was, is] = [before.get(path), now.get(path)];
      if (was !== is) carried.push({ path, was: was ?? null, content: is ? await this.repo.read(is) : null });
    }
    // Ours can be made again on top of theirs, and then who saved what is read from the last commit both have.
    if (this.#fact("credited") === ours) this.#fact("credited", this.#fact("sent"));
    await this.#restore(carried, ours, this.#fact("sent"));
    await this.#ready();
  }

  // Safe to call again, when it was stopped anywhere.
  async #carry() {
    await this.#handedBack();
    const carried = this.sql.exec("SELECT path, was, content FROM carried").toArray();
    if (!carried.length) return this.#fact("open", "1");
    // A push whose answer was lost: it has all of these, whatever was changed there since.
    const landed = this.#fact("ours") && (await this.repo.has(this.#fact("ours")));
    const there = await this.repo.files(await this.repo.head());
    // One commit for each person whose changes waited.
    const files = new Map();
    const keep = async (path, content, from = path) => {
      const { name = null, at } = this.sql.exec("SELECT name, at FROM changes WHERE path = ? AND sent = 0 ORDER BY id DESC LIMIT 1", from).toArray()[0] ?? {};
      if (!files.has(name)) files.set(name, { at, list: [] });
      files.get(name).list.push({ path, content });
      if (content !== null) there.set(path, await blobOf(content));
    };
    for (const { path, was, content } of landed ? [] : carried) {
      const now = there.get(path) ?? null;
      const wanted = content === null ? null : await blobOf(content);
      if (now === wanted) continue;
      if (now === was) await keep(path, content);
      // Changed in both: the other one stays, and this one is kept beside it.
      else if (await this.#redo(path, now, keep)) continue;
      else if (content !== null && ![...there].some(([one, oid]) => oid === wanted && placeOf(one) === placeOf(path))) await keep(`${this.#free(path.slice(0, -3), (one) => there.has(`${one}.md`))}.md`, content, path);
    }
    for (const [name, { at, list }] of files) await this.repo.commit(list, "Keep notes the repository didn't have", { name, at });
    // Together: open without them carried, or carried and not open, would lose them.
    this.ctx.storage.transactionSync(() => {
      this.#fact("open", "1");
      this.sql.exec("DELETE FROM carried");
    });
  }

  // Makes the small changes the repository doesn't have to its newer text. False when there are others, or one of them no longer fits.
  async #redo(path, now, keep) {
    const waiting = this.sql.exec("SELECT change FROM changes WHERE path = ? AND sent = 0 ORDER BY id", path).toArray();
    if (!now || !waiting.length || waiting.some(({ change }) => !change)) return false;
    let content = await this.repo.read(now);
    for (const { change } of waiting) if ((content = changed(content, JSON.parse(change))) === null) return false;
    // So that being stopped here doesn't make them twice.
    this.sql.exec("UPDATE carried SET was = ?, content = ? WHERE path = ?", now, content, path);
    await keep(path, content);
    return true;
  }

  // Where this desk's repository is and a key to it, both good for an hour.
  async #remote() {
    if (this.#token?.until > Date.now()) return this.#token;
    const late = new Promise((_, reject) => setTimeout(() => reject(new Error("The repository took too long")), 20_000));
    return (this.#token = await Promise.race([this.#open(), late]));
  }

  async #open() {
    const row = await this.env.DB.prepare("SELECT github FROM accounts WHERE id = ?").bind(this.#fact("name")).first();
    this.#fact("github", row?.github ?? null);
    return row?.github ? githubRemote(this.env, JSON.parse(row.github)) : this.#artifacts();
  }

  // Ours is made when the desk is first used.
  async #artifacts() {
    const { ARTIFACTS } = this.env;
    const name = `desk-${this.#fact("name")}`;
    const open = () => ARTIFACTS.get(name);
    // Creating one that exists is refused, so an outage here can't start a desk's history again.
    const repo = await open().catch(async () => { await ARTIFACTS.create(name); return open(); });
    const [{ remote }, { plaintext }] = await Promise.all([repo.info(), repo.createToken("write", 3600)]);
    return { url: remote, authorization: `Bearer ${plaintext}`, until: Date.now() + 3_000_000 };
  }

  // Refused before it was sent, or at the last moment, which a repository that takes nothing from us says in the same way.
  #beaten = async ({ code }) => code === "PushRejectedError" || (code === "GitPushError" && (await this.repo.refs(await this.#remote())).get(MAIN) !== this.#fact("sent"));

  // True when the repository has every commit.
  async #send() {
    const head = await this.repo.head();
    if (this.#fact("sent") !== head) {
      const push = async () => this.#fact("sent", await this.repo.push(await this.#remote(), { from: this.#fact("sent") }));
      try {
        for (let tries = 1; ; tries += 1) {
          const error = await push().then(() => null, (refused) => refused);
          if (!error) break;
          // Someone else's change got there first: take that in, and try again on top of it.
          if (tries === TRIES || !(await this.#beaten(error))) throw error;
          await this.#rejoin();
        }
      } catch {
        this.#token = null;
        return false;
      }
    }
    this.sql.exec("UPDATE changes SET sent = 1 WHERE sent = 0");
    if (!this.#fact("left")) await this.ctx.storage.deleteAlarm();
    return true;
  }
}
