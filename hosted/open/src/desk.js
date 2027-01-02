// One person's desk: their notes, ready to search, and their whole Git repository, in one Durable Object. Every save is a commit, and it
// counts as saved once the desk's own repository has it too: in Cloudflare Artifacts, or on GitHub if they moved it there.
import { DurableObject } from "cloudflare:workers";
import git from "isomorphic-git";
import { count } from "./accounts.js";
import { githubRemote } from "./github.js";
import { cardOf, cardTime, changed, contentOf, dated, marked, marksOf, nextOf, statusOf, titleOf, undone } from "./notes.js";
import { BATCH, FULL, MAIN, openRepo, UNPACKED } from "./repo.js";
import { created } from "./task-links.js";
import { taskMove } from "./task-move.js";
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
// Raised when what `#reindex` makes of a repository changes.
const INDEX = "5";
const RETRY = 60_000;
const TRIES = 8;
// Someone else needs one to two seconds to fetch, put their change on top and push. This leaves them that, whichever part of it they are in.
const ROOM = 3000;
// How long the same small change, asked for again, is taken for one whose answer was lost.
const REPEAT = 10 * RETRY;
const WHOLE = 5;
const LISTED = 100;
// Of what is still to do, more, because what is left out could be forgotten.
const TO_DO = 300;
// Those changed last say what comes next. Any other says it when it is read.
const NEXT = 30;
// Someone's own note of how they like things. The Desk plugin reads the same one.
const LIKES = "AGENTS.md";
// All of it goes with every search, so it can hold only so much.
const LIKED = 4000;
// Where the Desk plugin leaves notes for someone, in their own part.
const INBOX = "_inbox/";
const TOLD = 5;
const REPLY = 60_000;
// Characters. Claude can save less than half of this in one note, but on GitHub they can put a file of any size there. It is at most 3 MB, and a row takes 8 with the title and all (measured 2026-12-27).
const LONGEST = 1_000_000;
/** The version of a note longer than that, or of one that can't be read. It is listed with a line saying where to read it, and can only be forgotten here. */
export const TOO_LONG = "too-long";
// Bytes. A desk comes back to us from GitHub only when it is smaller, because at `FULL` it takes no more saves. One took 5 to 8 KB on a desk of 106 MB (measured 2026-12-27), so there is room for at least 1,200.
const FITS = 40_000_000;
const COPYING = 30 * RETRY;
const DAY = 86_400_000;
// How long a search goes on naming a lost save that a later change replaced.
const NAMED = 7 * DAY;
// Characters of notes that go in search in one go, or 10,000 notes when they are short, so that most desks are done in their first answer. After each `STEP` of them it waits until they are stored.
const PORTION = 40_000_000;
const STEP = 2_000_000;
// A desk held in part gathers old folder listings with every commit. This many more than it needs, about 2,000 commits, and it takes them afresh.
const OLD = 20_000;
// After two stops past 50 MB take only part, and after three more try once a day. A deploy can stop even a small desk, so it takes many more stops to do the same without evidence of its size.
const STOPS = 5;
const HALF = 2;
const EARLY = 20;
const LAST = EARLY + STOPS - HALF;
/** What a desk whose repository can't be taken in fails with. */
export const TOO_BIG = "This desk's repository is too big to open here";
/** What anything about a note that couldn't be fetched just now fails with, so that it isn't taken for missing. */
export const NOT_HERE = "That note isn't here yet";
export const NOT_READY = "Desk hasn't finished checking the names";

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
  #waiting = [];
  #token = null;
  #copies = 0;
  #copied = 0;
  // When the last look at GitHub that ended had begun.
  #looked = 0;
  #sending = false;
  // Those who wait for something that what goes on now may do before it ends.
  #soon = new Set();
  #behind = 0;
  #ringing = false;
  // While it is first taken in part, and `part` isn't set yet.
  #parting = false;
  #saved = 0;
  #run = 0;
  #hurry = null;
  #history = null;

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.#start();
    if (ctx.id.name && !this.#fact("name")) this.#fact("name", ctx.id.name);
  }

  #start() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS facts (name TEXT PRIMARY KEY, value TEXT)");
    const index = this.#fact("index");
    if (index !== INDEX) {
      // A repair on a whole GitHub desk could advance `indexed` past another note's change.
      // Version 4 has the same rows, so compare versions once and keep the matching notes.
      if (index !== "4") {
        this.sql.exec("DROP TABLE IF EXISTS words");
        this.sql.exec("DROP TABLE IF EXISTS notes");
        this.sql.exec("DROP TABLE IF EXISTS due");
      }
      if (index !== "4" || (this.#fact("github") && !this.#fact("part"))) this.sql.exec("UPDATE facts SET value = '' WHERE name = 'indexed'");
      this.#fact("index", INDEX);
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL, version TEXT NOT NULL, status TEXT, marks TEXT NOT NULL DEFAULT '{}')");
    this.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(title, body, content='notes', content_rowid='id', tokenize='porter unicode61')");
    // Everything about a note that comes after its text in the row, without reading through every text to get there. Each search and save needs that.
    this.sql.exec("CREATE INDEX IF NOT EXISTS notes_brief ON notes (version, name, status, marks)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS notes_for ON notes (lower(json_extract(marks, '$.for'))) WHERE lower(json_extract(marks, '$.for')) IS NOT NULL");
    // Notes the commit `indexed` has that search doesn't have yet, or only as they were.
    this.sql.exec("CREATE TABLE IF NOT EXISTS due (path TEXT PRIMARY KEY, oid TEXT NOT NULL)");
    // What their repository said it doesn't have, since when, and when to ask for it again.
    this.sql.exec("CREATE TABLE IF NOT EXISTS refused (oid TEXT PRIMARY KEY, since INTEGER NOT NULL, next INTEGER NOT NULL)");
    // What each commit the repository didn't have did to a note, when this store took what is there, until it is made again on top.
    this.sql.exec("CREATE TABLE IF NOT EXISTS again (id INTEGER PRIMARY KEY, oid TEXT, path TEXT NOT NULL, was TEXT, content TEXT, change TEXT, name TEXT, at INTEGER, message TEXT)");
    // A missing text is never a deletion (null content in `again`). Keep its two blob names even if the next download replaces the whole history.
    this.sql.exec("CREATE TABLE IF NOT EXISTS held (oid TEXT NOT NULL, path TEXT NOT NULL, was TEXT, blob TEXT NOT NULL, name TEXT, at INTEGER, message TEXT, superseded INTEGER NOT NULL DEFAULT 0, sending INTEGER NOT NULL DEFAULT 0, successor TEXT, PRIMARY KEY (oid, path))");
    // Every change until the repository has it, and small ones for a while after. `change` is null for a whole note, and `made` is its commit, or null when a newer one stayed instead.
    this.sql.exec("CREATE TABLE IF NOT EXISTS changes (id INTEGER PRIMARY KEY, path TEXT NOT NULL, who TEXT, name TEXT, change TEXT, at INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, made TEXT, detached INTEGER NOT NULL DEFAULT 0)");
    // Desks from before each save kept its own commit, maybe stopped halfway through this. `ours` was the newest commit that waited, and small changes are made again only when all of a note's are small.
    const has = (name, words = "") => this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = ? AND instr(sql, ?)", name, words).toArray().length;
    if (!has("changes", "made")) this.sql.exec("ALTER TABLE changes ADD COLUMN made TEXT");
    if (!has("changes", "detached")) this.sql.exec("ALTER TABLE changes ADD COLUMN detached INTEGER NOT NULL DEFAULT 0");
    if (!has("held", "superseded")) this.sql.exec("ALTER TABLE held ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0");
    if (!has("held", "sending")) this.sql.exec("ALTER TABLE held ADD COLUMN sending INTEGER NOT NULL DEFAULT 0");
    if (!has("held", "successor")) this.sql.exec("ALTER TABLE held ADD COLUMN successor TEXT");
    if (has("carried")) this.ctx.storage.transactionSync(() => {
      const ours = this.#fact("ours");
      for (const { path, was, content } of this.sql.exec("SELECT path, was, content FROM carried").toArray()) {
        const waiting = this.sql.exec("SELECT change, name, at FROM changes WHERE path = ? AND sent = 0 ORDER BY id", path).toArray();
        const { name = null, at = null } = waiting.at(-1) ?? {};
        for (const { change } of waiting.length && waiting.every((one) => one.change) ? waiting : [{ change: null }]) this.sql.exec("INSERT INTO again (oid, path, was, content, change, name, at) VALUES (?, ?, ?, ?, ?, ?, ?)", ours, path, was, content, change, name, at);
      }
      this.sql.exec("DROP TABLE carried");
    });
    // Who changed each note last, and when, from the commits up to `credited`.
    this.sql.exec("CREATE TABLE IF NOT EXISTS saved (path TEXT PRIMARY KEY, name TEXT, at INTEGER NOT NULL)");
    this.repo = openRepo(this.ctx.storage, async ({ folders } = {}) => (this.#fact("part") || this.#parting || (folders && this.#fact("github")) ? this.#remote() : null));
  }

  /** Saves, changes or removes one note. `known` is the last commit the account was told of, which shows a store that was put back to an earlier day. Answers `{ state, ... }`: saved, waiting (kept here, not yet in the repository), same, again (this small change was made a moment ago), stale, unclear (the piece to replace isn't there exactly once), missing, long, wordy (more than a search can say of how they like things) or full. `shared` says other people write there, so Desk puts who said it in the note. */
  save(change) {
    this.#history?.abort();
    if (change.tracked && change.note && (change.archive !== undefined || change.folder)) return this.#next(() => this.#moveTask(change));
    return new Promise((resolve, reject) => {
      this.#waiting.push({ change, resolve, reject });
      if (this.#waiting.length === 1) this.#next(() => this.#together(), () => true).catch(() => {});
    });
  }

  // Every save that waits goes in one turn: they read the repository once and are pushed together. Each is a commit of its own and gets an answer of its own.
  async #together() {
    let all = [];
    try {
      await this.#ready();
      if (this.#fact("github")) await this.#room();
      all = this.#waiting.splice(0);
      if (this.#fact("github") || this.#fact("moving")) await this.#look();
    } catch (error) {
      for (const { reject } of all.length ? all : this.#waiting.splice(0)) reject(error);
      return;
    }
    const made = [];
    for (const one of all) await this.#save(one.change).catch(async (error) => {
      await this.#mend(error);
      return this.#save(one.change);
    }).then((done) => (typeof done === "function" ? made.push({ ...one, done }) : one.resolve(done)), one.reject);
    if (!made.length) return;
    // They are commits here by now, and the alarm sends them, whatever fails.
    const sent = await this.#send().catch((error) => { console.error(error); return false; });
    this.#saved = Date.now();
    for (const { done, resolve, reject } of made) await done(sent).then(resolve, reject);
  }

  /** The notes that match `words` best, or the one called `note`, or a list of names when there is nothing to show. `unsent` says the repository doesn't have the newest change yet, `held` names saves whose text was lost, and `filling` says how many notes there can't be searched yet. `told` is what was left for `me` there and isn't done, and `likes`, only from a place of their own, how they like things. */
  async search({ words = "", note, status = "", known, root = "", shared, me }) {
    const path = note && pathOf(note.normalize("NFC"), root);
    const unread = () => path && this.#due(path);
    // Neither a save that is being sent nor the daily try for all of a big desk holds this up, because Desk looked just before it.
    const ready = async () => this.#fact("open") === "1" && this.#fact("indexed") === (await this.repo.head()) && (!this.#due() || (await this.#goesOn())) && (!known || this.#fact("github") || (await this.repo.has(known)));
    if (!(await ready())) {
      const pushing = () => note && this.#sending;
      if (!pushing()) await this.#sooner(() => pushing() || ready(), () => this.#ready(known));
    }
    const asked = Date.now();
    const seen = () => !this.#fact("github") || this.#sending || this.#history || asked - this.#looked <= RETRY;
    if (!seen()) await this.#sooner(seen, () => this.#look());
    // Even a desk that was ready can be halfway through replay after looking at GitHub.
    if (path && !(await ready())) throw new Error(NOT_READY);
    const part = Boolean(this.#fact("part"));
    if (unread()) {
      // A save ahead of this fetch can start pushing while we wait for our turn.
      if (!this.#sending) await this.#sooner(() => this.#sending || !unread(), () => this.#fill(path));
      if (unread()) throw new Error(NOT_HERE);
    }
    const long = this.sql.exec(`SELECT name, title FROM notes WHERE ${HERE} AND version = ?2 LIMIT 10`, root, TOO_LONG).toArray().map(this.#shown(root));
    const held = this.sql.exec("SELECT path, blob, superseded FROM held WHERE sending = 0 AND (superseded = 0 OR superseded > ?2) AND substr(path, 1, length(?1)) = ?1 ORDER BY at", root, Date.now() - NAMED).toArray().map(({ path, blob, superseded }) => ({ name: nameOf(path, root), version: blob.slice(0, 12), superseded }));
    return { ...this.#find(words.normalize("NFC"), note?.normalize("NFC"), root, status), long, ...this.#forThem(root, shared, me), part, filling: this.#filling(root), held, unsent: this.#fact("sent") !== this.#fact("indexed") };
  }

  #forThem(root, shared, me = null) {
    const [whose, who] = shared ? ["lower(json_extract(marks, '$.for')) = lower(?2)", me] : ["name BETWEEN ?2 AND ?2 || char(1114111)", root + INBOX];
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

  /** A zip of every note, and of the repository with all its history unless only part of it is here. */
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
    yield ["Desk/Read me.txt", `Your notes are in the notes folder. Any app that opens text files can read them.\n${this.#fact("part") ? "\nEvery earlier version, and every file that isn't a note, is in your repository on GitHub.\n" : head ? "\nhistory.git is a Git repository with every version of them. To open it: git clone history.git\n" : ""}`];
    if (!head) return;
    // Listed before anything is read, so whatever goes missing from here on is noticed.
    const history = this.#fact("part") ? [] : this.repo.folder(head);
    for await (const [path, , body] of this.#bodies([...(await this.repo.files(head))])) yield [`Desk/${path}`, body];
    for (const [path, read] of history) yield [`Desk/history.git/${path}`, read()];
  }

  /** Whether one of someone's GitHub repositories can take this desk: an empty one that no other desk is in, the one it is in, or one with nothing but this desk in it, as after a move that stopped halfway. "part" when only part of this desk is here, which can't fill another one. */
  fits(github) {
    return this.#next(async () => {
      await this.#ready();
      if (this.#isIn(github)) return true;
      return this.#fact("part") ? "part" : this.#fits(github, await githubRemote(this.env, github));
    });
  }

  // Whether it is too big to come back to us.
  #outgrown = () => Boolean(this.#fact("part")) || this.sql.databaseSize >= FITS;
  #isIn = ({ id }) => JSON.parse(this.#fact("github"))?.id === id;

  async #fits({ id }, remote) {
    if (await this.env.DB.prepare("SELECT 1 FROM accounts WHERE json_extract(github, '$.id') = ? AND id <> ?").bind(id, this.#fact("name")).first()) return false;
    for (const [ref, commit] of await this.repo.refs(remote)) if (ref !== MAIN || !(await this.repo.has(commit))) return false;
    return true;
  }

  // A repository can allow reads but not writes. Never reuse this key for the next save.
  async #canRead() {
    const github = this.#fact("github");
    if (!github || this.#fact("erased")) return undefined;
    try {
      await this.repo.refs(await githubRemote(this.env, JSON.parse(github), { readOnly: true }));
      return true;
    } catch (error) {
      return this.#failed("look", error);
    }
  }

  /** The repository picker only checks for read access. The account page also sends what is waiting. */
  reachable({ readOnly = false } = {}) {
    return this.#next(async () => {
      if (readOnly) return { read: await this.#canRead() };
      await this.#ready();
      return { reached: (await this.#look()) && (await this.#send()), part: Boolean(this.#fact("part")), outgrown: this.#outgrown() };
    });
  }

  /** Takes in what changed on their GitHub with nobody asking. False when it couldn't be reached. */
  catchUp() {
    return this.#next(async () => {
      await this.#ready();
      return this.#look();
    }, () => this.#behind > 0);
  }

  /** Keeps the desk in the repository `github` from now on, or with us again when that is null. All of it is there before anything changes. Answers `{ read }`, which is false when the old repository couldn't be read for what changed there, or false when the new one has something else in it. With `stays` it is too big and nothing moved, and that says whether "part" or the "whole" of it is here. */
  move(github) {
    return this.#next(async () => {
      await this.#ready();
      // Desk was taken off their repository and put back on it.
      const same = github && this.#isIn(github);
      // A stale page can offer a move we already know we can't make. Only check read access then.
      if (!same && this.#fact("github") && (github ? this.#fact("part") : this.#outgrown())) {
        return { stays: this.#fact("part") ? "part" : "whole", read: await this.#canRead() };
      }
      // Anything only the old repository has comes too. Ours is erased afterwards, so it has to be read; theirs stays, so it may be out of reach.
      const read = same || (await this.#look());
      if (!same && this.#fact("part")) return { stays: "part", read };
      // With us it would soon take no more saves. It can have grown since all of it was counted, so that is done again, and it is as big as it gets once every note is in search.
      if (!github && this.#fact("github")) {
        if (this.#outgrown()) return { stays: "whole", read };
        if (read) await this.#afresh();
        for (let left = Infinity; read && this.#filling("") < left; ) { left = this.#filling(""); await this.#fill(); }
        if (this.#outgrown()) return { stays: this.#fact("part") ? "part" : "whole", read };
      }
      if (!same) {
        if (!read && !this.#fact("github")) throw new Error("Our repository can't be read");
        // Whichever way this ends, the alarm reads where the desk is, and erases ours if it is on GitHub.
        this.#fact("left", "1");
        await this.#wakeBy(Date.now() + RETRY);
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
    this.#ringing = true;
    await this.#next(async () => {
      if (this.#fact("erased")) return;
      // Set before trying, so that no failure ends the tries; #send clears it once everything is sent.
      await this.ctx.storage.setAlarm(Date.now() + 10 * RETRY);
      const began = Date.now();
      let sent = false;
      try {
        // Catching up with GitHub already fills one batch if it advances the index.
        const indexed = this.#fact("indexed");
        if (this.#fact("part") && this.#due()) await this.#look();
        await this.#ready(null, indexed === this.#fact("indexed"));
        // A repaired store can have the missing text again without a change on GitHub.
        for (const { path, blob } of this.sql.exec("SELECT path, blob FROM held WHERE superseded = 0 AND sending = 0").toArray()) {
          if ((await this.#waitingText(path, blob)) === null) continue;
          await this.#rejoin();
          break;
        }
        if (this.#fact("left")) {
          await this.#remote();
          if (this.#fact("github")) await this.#drop();
          this.#fact("left", null);
        }
        sent = await this.#send();
      } finally {
        if (!sent) await this.#cutOff(began);
      }
    }, () => this.#behind > 0).finally(() => (this.#ringing = false));
  }

  // One at a time: two chats saving together would otherwise build on the same commit and lose one of them. `hurry` says whether what isn't needed yet can wait.
  #next(work, hurry = () => this.#waiting.length > 0) {
    this.#behind += 1;
    const turn = this.#line.then(() => ((this.#behind -= 1), (this.#hurry = hurry), work())).finally(() => this.repo.rest());
    this.#line = turn.catch(() => {});
    return turn;
  }

  // Waits for a turn to do `work`, or only until `done` says that what goes on before it has done it.
  #sooner(done, work) {
    return new Promise((resolve, reject) => {
      const look = async () => {
        if (await done()) {
          this.#soon.delete(look);
          resolve();
        }
      };
      this.#soon.add(look);
      // A push can end before our turn. Don't fetch for a search that already answered.
      this.#next(async () => !this.#soon.has(look) || (await done()) || work()).then(resolve, reject).finally(() => this.#soon.delete(look));
    });
  }
  // A check that fails is made again in its own turn.
  #tell = () => Promise.allSettled([...this.#soon].map((look) => look()));

  #fact(name, value) {
    if (value === undefined) return this.sql.exec("SELECT value FROM facts WHERE name = ?", name).toArray()[0]?.value ?? null;
    this.sql.exec("INSERT OR REPLACE INTO facts VALUES (?, ?)", name, value);
  }

  #shown = (root) => (note) => ({ ...note, marks: JSON.parse(note.marks ?? "{}"), name: nameOf(note.name, root), saved: this.sql.exec("SELECT name AS who, at FROM saved WHERE path = ?", note.name).toArray()[0] });
  #note = (path) => this.sql.exec("SELECT name, title, body, version, marks FROM notes WHERE name = ?", path).toArray()[0];
  // The last changed first. A card says when that was, for a desk whose history isn't all here.
  #names = (root, status = "") => this.sql.exec(`SELECT notes.name, title, status, marks${status && ", body"} FROM (SELECT notes.id AS best, coalesce(saved.at, json_extract(marks, '$.at'), 0) AS last FROM notes INDEXED BY notes_brief LEFT JOIN saved ON saved.path = notes.name WHERE ${HERE} AND ${WANTED} ORDER BY last DESC, best DESC LIMIT ?3) JOIN notes ON notes.id = best ORDER BY last DESC, best DESC`, root, status, status ? TO_DO : LISTED).toArray().map(({ body, ...note }, at) => ({ ...this.#shown(root)(note), next: body && at < NEXT ? nextOf(body) : undefined }));

  // A move cannot be sent as a series of note edits. Publish it against the exact tree we read,
  // then advance our copy. A stop on either side of the push leaves no unsent files to replay.
  async #moveTask(change) {
    await this.#ready(change.known);
    await this.#room();
    const { note, version, by } = change;
    const retry = { state: "retry" };
    let refused;
    for (let tries = 0; tries < TRIES; tries++) {
      if (!(await this.#look())) return retry;
      if (this.#fact("sent") !== (await this.repo.head()) && !(await this.#send())) return retry;
      const base = await this.repo.head();
      if (!base) return { state: "missing", others: [] };
      if (refused === base || this.#fact("sent") !== base || this.#due() || this.sql.exec("SELECT 1 FROM held WHERE superseded = 0 LIMIT 1").toArray().length) return retry;
      if (!this.#fact("github") && this.sql.databaseSize >= FULL) return { state: "full" };
      const entries = await this.repo.entries(base);
      const plan = await taskMove(change, {
        entries, tracks: this.#tracks(""),
        read: (path) => {
          const row = this.#note(path);
          if (row?.version === entries.get(path).oid.slice(0, 12)) return row.body;
        },
        records: (paths) => this.#bodies(paths),
        last: async (name) => {
          const last = JSON.parse(this.#fact(`moved:${name}`));
          if (last?.note !== note || last.version !== version || !(await this.repo.stayed(name, last.head))) return false;
          const current = this.#note(name);
          return current && (entries.get(name).oid === last.blob || (last.created && created(current.body) === last.created));
        },
      });
      if (plan.state === "stale") return { state: "stale", note: this.#shown("")(this.#note(note)) };
      if (plan.state === "there") return { ...plan, version: entries.get(plan.name).oid.slice(0, 12) };
      if (plan.state) return plan;
      const { from, to, name, edits, known } = plan;
      for (const { path, before } of edits) {
        if (await blobOf(before) !== entries.get(path).oid) return { state: "blocked", why: `Desk can't rewrite ${path} without changing other bytes. Check its text with the Desk plugin first.` };
      }
      const { head, take } = await this.repo.move(base, from, to, edits, { name: by });
      const blob = await this.repo.find(head, name);
      this.#fact(`moved:${name}`, JSON.stringify({ note, version, head, blob, created: plan.created }));
      this.#fact("moving", JSON.stringify({ from, to, paths: edits.map(({ path }) => path) }));
      try {
        await this.repo.push(await this.#remote(), { from: base, candidate: head, known });
      } catch (error) {
        this.#looked = 0;
        if (error.code === "GitPushError") {
          refused = base;
          continue;
        }
        this.#failed("push", error);
        return retry;
      }
      this.ctx.storage.transactionSync(() => {
        take();
        this.#fact("sent", head);
        this.#fact("moving", null);
      });
      this.#saved = Date.now();
      await this.#settle();
      await this.#fill(name);
      return { state: "saved", name, version: this.#note(name).version, status: plan.status, finished: plan.finished, bytes: this.sql.databaseSize, commit: head };
    }
    return retry;
  }

  // Its answer when nothing changed, or else what says how it ended once it is `sent`.
  async #save({ title, text, note, version, forget, find, add, marks = {}, folder, who = null, by = null, known, root = "", shared, tracked }) {
    await this.#ready(known);
    if (note) await this.#fill(pathOf(note.normalize("NFC"), root));
    let old = note && this.#note(pathOf(note.normalize("NFC"), root));
    // The first thing they say about how they like things starts that note, as a small change like the ones after it.
    const first = !old && !shared && add && note === LIKES;
    if (first) old = { name: root + LIKES, body: "# How I like things\n" };
    if (note && !old) return { state: "missing", others: this.#names(root), filling: this.#filling(root) };
    if (old?.version === TOO_LONG && !forget) return { state: "long" };
    // One piece, more at the end or a status needs no version, because it is made to the note as it is now.
    const small = old && !forget && (find || text === undefined) ? { find, text, add, ...marks } : null;
    const change = small && JSON.stringify(small);
    let content = null;
    if (small) {
      const lately = this.sql.exec("SELECT 1 FROM changes WHERE path = ? AND who IS ? AND change = ? AND at > ?", old.name, who, change, Date.now() - REPEAT).toArray().length;
      const left = lately ? undone(old.body, small) : small;
      if (lately && !Object.keys(left).length) return async (sent) => ({ state: sent ? "again" : "waiting", name: nameOf(old.name, root), version: old.version });
      content = changed(old.body, left);
      if (content === null) return { state: "unclear", note: this.#shown(root)(old) };
    } else if (!forget) content = contentOf(text, title, old, marks);
    // Who said it is Desk's to write: the one who made the note, whatever its text says and whoever changes it later.
    if (content && shared) content = marked(content, { by: (old ? marksOf(old.body).by : by) ?? "" });
    if (small && !shared && old.name === root + LIKES && content.length > Math.max(LIKED, old.body.length)) return { state: "wordy", note: this.#shown(root)(old), most: LIKED };
    if (content?.length > LONGEST) return { state: "long" };
    if (content && !old) await this.#fill(await blobOf(content));
    // First, because whoever never got the answer to a save asks again with the version from before it.
    const same = content && (old ? old.body === content && old : this.sql.exec(`SELECT name, version FROM notes WHERE ${HERE} AND version = ?2 AND body = ?3`, root, await versionOf(content), content).toArray()[0]);
    if (same) return async (sent) => ({ state: sent ? "same" : "waiting", name: nameOf(same.name, root), version: same.version });
    if (old && !small && old.version !== version) return { state: "stale", note: this.#shown(root)(old) };
    if (!forget && !this.#fact("github") && this.sql.databaseSize >= FULL) {
      if (!this.#fact("compacted")) {
        await this.repo.compact();
        this.#fact("compacted", "1");
      }
      if (this.sql.databaseSize >= FULL) return { state: "full" };
    }

    // Something to do that goes in one of the Desk plugin's tracks is a card there, in a folder of its own.
    const tracks = !old && marks.status ? this.#tracks(root) : [];
    const end = tracks.includes(folder) ? "/task.md" : ".md";
    if (tracked && tracks.length && end === ".md") return { state: "trackless", tracks };
    const moving = JSON.parse(this.#fact("moving"));
    const taken = (one) => {
      if (this.#there(one + end)) return true;
      if (!tracked || end === ".md") return false;
      return moving?.to.replace("/_archive/", "/") === one || this.#there(`${root}${folder}/_archive/${one.split("/").at(-1)}${end}`);
    };
    const path = old?.name ?? `${this.#free(`${root}${folder ? `${folder}/` : `${FOLDER}${month()}/`}${slugOf(title ?? titleOf(text))}`, taken)}${end}`;
    // A lost move reply leaves only its own paths in doubt. Unrelated saves can still queue offline.
    if (moving && (path.startsWith(`${moving.from}/`) || path.startsWith(`${moving.to}/`) || moving.paths.includes(path))) return { state: "retry" };
    if (end !== ".md") content = cardOf(content, { track: folder, at: Date.now() });
    else if (content) content = dated(content, Date.now());
    // Set before the commit, so a restart at any point after it still sends it. One that is sooner stays, because it goes on filling search.
    await this.#wakeBy(Date.now() + RETRY);
    const head = await this.repo.commit([{ path, content }], `${forget ? "Forget" : old ? "Change" : "Save"} ${nameOf(path)}`, { name: by });
    const blob = content && (await blobOf(content));
    const saved = content && { title: titleOf(content), body: content, version: blob.slice(0, 12) };
    const id = this.ctx.storage.transactionSync(() => {
      this.#index(path, saved);
      // Whoever has the lost text saves it again, there or as a new note. It is safe then, and the first save must not be made as well. The same text in someone else's folder is another note.
      if (blob) this.sql.exec("DELETE FROM held WHERE sending = 0 AND blob = ?1 AND (path = ?2 OR (?3 AND substr(path, 1, length(?4)) = ?4))", blob, path, Number(!old), root);
      this.sql.exec("UPDATE held SET superseded = ? WHERE superseded = 0 AND path = ?", Date.now(), path);
      this.sql.exec("DELETE FROM changes WHERE sent = 1 AND at < ?", Date.now() - REPEAT);
      this.#credit(path, by, Date.now());
      this.#fact("credited", head);
      this.#fact("indexed", head);
      return this.sql.exec("INSERT INTO changes (path, who, name, change, at, made) VALUES (?, ?, ?, ?, ?, ?) RETURNING id", path, who, by, change, Date.now(), head).one().id;
    });
    return async (sent) => {
      // Joining a repository that had moved on can have made this commit again, under another name or to newer text.
      const kept = this.sql.exec("SELECT path, made, sent FROM changes WHERE id = ?", id).one();
      // The repository had a newer one, which stays until they have seen it.
      if (forget && !kept.made && this.#note(kept.path)) return { state: "stale", note: this.#shown(root)(this.#note(kept.path)) };
      // Of what they wrote, and not of what someone after them made of it.
      const replayed = content && kept.made && (kept.made !== head || kept.path !== path);
      const keptBlob = replayed ? await this.repo.find(kept.made, kept.path).catch(() => null) : null;
      return { state: sent && kept.sent ? "saved" : "waiting", name: nameOf(kept.path, root), version: keptBlob?.slice(0, 12) ?? saved?.version, was: old && statusOf(old.body), whom: content && marksOf(content).for, bytes: this.sql.databaseSize, commit: this.#fact("sent") };
    };
  }

  // The folders that hold task cards. The plugin makes a card in a folder that has no track.md too.
  #tracks = (root) => [...new Set(this.sql.exec("SELECT name FROM (SELECT name FROM notes UNION SELECT path FROM due) WHERE substr(name, 1, length(?1)) = ?1 AND (name GLOB '*/track.md' OR name GLOB '*/task.md')", root).toArray().map(({ name }) => /^([^_/][^/]*)\/(track|[^_/][^/]*\/task)\.md$/.exec(name.slice(root.length))?.[1]).filter(Boolean))].sort();
  #there = (path) => this.#note(path) || this.#due(path);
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
    const { id } = this.sql.exec("INSERT INTO notes (name, title, body, version, status, marks) VALUES (?, ?, ?, ?, ?, ?) RETURNING id", name, note.title, note.body, note.version, statusOf(note.body), JSON.stringify({ ...marksOf(note.body), at: cardTime(note.body) })).one();
    this.sql.exec("INSERT INTO words (rowid, title, body) VALUES (?, ?, ?)", id, note.title, note.body);
  }

  // Whether the alarm comes to put the rest in search.
  #goesOn = async () => this.#ringing || (await this.ctx.storage.getAlarm()) !== null;

  // A lookup, a save and the remaining batches share one alarm. None may delay the others.
  async #wakeBy(at) {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || at < alarm) await this.ctx.storage.setAlarm(at);
  }

  // `rest` says this is that alarm. Nobody else waits for more than what is new, and a save for no more than a first step of that.
  async #ready(known, rest = false) {
    if (this.#fact("erased")) throw new Error("This desk was erased");
    // A store with nothing in it is a new desk, or one that was lost: its repository says which. Failing to ask is an error, never "new".
    if (this.#fact("open") === null || (this.#fact("sent") !== null && !(await this.repo.head()))) await this.#restore();
    if (known && !this.#fact("github") && !(await this.repo.has(known))) await (this.#fact("sent") === (await this.repo.head()) ? this.#restore() : this.#rejoin());
    // Something on GitHub that can't be taken in must not outlast its being put right there.
    await this.#settle(rest).catch(async (error) => {
      if (error.code === "NotFoundError" || !this.#fact("github") || (await this.repo.refs(await this.#remote())).get(MAIN) === this.#fact("sent")) return this.#mend(error);
      await this.#rejoin();
    });
  }
  async #settle(rest = false) {
    if (this.#fact("open") === "carry") await this.#carry();
    const head = await this.repo.head();
    const news = head && this.#fact("indexed") !== head;
    if (news) await this.#reindex(head);
    if (news || rest || !(await this.#goesOn())) await this.#fill();
  }

  // Counts this desk once when its tries have failed for 20 minutes, until it has sent everything again. `cut_off` is when the first of them began, or 0 once it is counted.
  async #cutOff(began) {
    const since = Number(this.#fact("cut_off") ?? began);
    this.#fact("cut_off", String(since));
    if (!since || began - since < 20 * RETRY) return;
    const known = await this.env.DB.prepare("SELECT ours FROM accounts WHERE id = ?").bind(this.#fact("name")).first();
    // A count that fails is made again after the next try.
    if (await count(this.env, known?.ours, "cut_off")) this.#fact("cut_off", "0");
  }

  // Why the repository didn't answer or take something is only counted, such as push_403, or key_403 when it gave no key to it: an error's own words can hold a name, and this Worker keeps no log.
  #failed(what, error) {
    console.error(error);
    this.#token = null;
    const [, status] = /(?:answered|HTTP Error:) (\d{3})\b/.exec(error.message) ?? [];
    count(this.env, false, `${error.step ?? what}_${status ?? (error.name === "TimeoutError" ? "timeout" : error.code === "GitPushError" ? "refused" : "other")}`);
    return false;
  }

  // On GitHub they can change their notes from anywhere, so this takes what changed there. False when it can't be reached: the desk still works from here.
  async #look() {
    const began = Date.now();
    try {
      const remote = await this.#remote();
      const there = (await this.repo.refs(remote)).get(MAIN) ?? null;
      if (there === null && this.#fact("part")) throw new Error("The repository was emptied, and only part of it is here");
      if (there === null) {
        // Emptied, so all of it goes there again.
        this.#fact("sent", null);
        if (await this.repo.head()) await this.#wakeBy(Date.now() + RETRY);
      } else if (there !== this.#fact("sent")) await this.#rejoin();
      // Only replace a settled copy. A save, an unfinished download or a long catch-up takes priority.
      else if (this.#fact("part") && there === (await this.repo.head()) && this.#fact("open") === "1") {
        const last = this.#fact("whole_tried") ?? this.#fact("tried");
        if (!remote.part && Date.now() - last >= DAY && !this.#hurry() && !this.#copies && !this.#due()) {
          // A search only waits for what changed there, which is here by now.
          this.#looked = began;
          await this.#tell();
          if (!this.#hurry()) await this.#tryWhole(remote);
        } else if (this.repo.count() > Number(this.#fact("part")) + OLD) await this.#restore();
      }
      if (this.#fact("moving")) this.#fact("moving", null);
      return true;
    } catch (error) {
      return this.#failed("look", error);
    } finally {
      this.#looked = began;
      await this.#tell();
    }
  }

  // Lists what is new in the commit `head` as due, all at once, so that stopping anywhere loses nothing.
  async #reindex(head) {
    let from = this.#fact("indexed");
    // When that commit isn't here any more, every note is compared.
    const news = (from && (await this.repo.differ(from, head).catch(() => (from = null)))) || (await this.repo.differ(null, head));
    const credits = new Map();
    await this.repo.changes(this.#fact("credited"), (path, name, at) => { if (!credits.has(path)) credits.set(path, [name === "Desk" ? null : name, at]); });
    this.ctx.storage.transactionSync(() => {
      const due = new Map(this.sql.exec("SELECT path, oid FROM due").toArray().map(({ path, oid }) => [path, oid.slice(0, 12)]));
      if (!from) {
        this.sql.exec("DELETE FROM due");
        for (const { name } of this.sql.exec("SELECT name FROM notes").toArray()) if (!news.has(name)) news.set(name, []);
      }
      for (const [path, [, oid]] of news) {
        const had = this.sql.exec("SELECT version FROM notes WHERE name = ?", path).toArray()[0]?.version;
        this.sql.exec("DELETE FROM due WHERE path = ?", path);
        // Who changed it since isn't known when that commit isn't here.
        if ((due.get(path) ?? had) !== oid?.slice(0, 12)) this.sql.exec("DELETE FROM saved WHERE path = ?", path);
        if (oid && had === oid.slice(0, 12)) continue;
        if (oid) this.sql.exec("INSERT INTO due VALUES (?, ?)", path, oid);
        else this.#index(path, null);
      }
      for (const [path, credit] of credits) this.#credit(path, ...credit);
      this.sql.exec("DELETE FROM saved WHERE path NOT IN (SELECT name FROM notes UNION SELECT path FROM due)");
      this.#fact("credited", head);
      this.#fact("indexed", head);
    });
  }

  #filling = (root) => this.sql.exec("SELECT count(*) AS n FROM due WHERE substr(path, 1, length(?1)) = ?1", root).one().n;
  #due = (path = null) => this.sql.exec("SELECT path FROM due WHERE ?1 IS NULL OR path = ?1 LIMIT 1", path).toArray()[0];

  // Puts what is due in search, or only the note at the path or with the content `one`. It does some of it now and the alarm goes on, so nobody waits for all of it and Cloudflare never stops it for taking too long.
  async #fill(one = null) {
    const some = () => this.sql.exec("SELECT path, oid FROM due WHERE ?1 IN (path, oid) OR (?1 IS NULL AND oid NOT IN (SELECT oid FROM refused WHERE next > ?3)) ORDER BY path LIKE '%AGENTS.md' DESC LIMIT ?2", one, BATCH, Date.now()).toArray().map(({ path, oid }) => [path, oid]);
    const part = this.#fact("part");
    let next = some();
    if (!next.length) {
      if (!one && this.#due()) await this.#nextBatch();
      return;
    }
    await this.#wakeBy(Date.now() + RETRY);
    try {
      // A desk held in part asks GitHub for these, so it takes one lot.
      let step = STEP;
      let few = 5;
      filling: for (let room = part ? 0 : PORTION; next.length; next = room > 0 ? some() : []) for await (const [files, oid, body] of this.#byBlob(next, true)) {
        // One refusal covers every path with the same text. Finish those paths before yielding.
        if (body !== null || !this.#maybe(oid)) for (const [path] of files) {
          const [title, long] = body === null ? [nameOf(path), true] : [titleOf(body), body.length > LONGEST];
          this.ctx.storage.transactionSync(() => {
            this.#index(path, { title, body: long ? `# ${title}\n\nThis note is too long to read or change here, or damaged. All that there is of it is in the desk's repository${this.#fact("github") ? "" : ", and in a copy downloaded from the account page"}.\n` : body, version: long ? TOO_LONG : oid.slice(0, 12) });
            this.sql.exec("DELETE FROM due WHERE path = ?", path);
            this.sql.exec("DELETE FROM refused WHERE oid NOT IN (SELECT oid FROM due)");
          });
          const size = (body?.length ?? 0) + 4000;
          room -= size;
          if ((step -= size) > 0) continue;
          step = STEP;
          await this.ctx.storage.sync();
          if (this.#hurry()) room = 0;
          if (room <= 0 && !part) break filling;
        }
        if (body === null && (one || !(few -= 1) || this.#hurry())) break filling;
      }
      if (one && some().length) throw new Error("The repository says it doesn't have that note");
      await this.#nextBatch();
    } catch (error) {
      // Search still works without them, and the alarm asks again.
      console.error(error);
      if (one) throw new Error(NOT_HERE);
    }
  }

  // An earlier alarm can ring while all remaining notes are still waiting for their retry.
  async #nextBatch() {
    const { next: soon } = this.sql.exec("SELECT min(coalesce(next, 0)) AS next FROM due LEFT JOIN refused USING (oid)").one();
    if (soon !== null) await this.#wakeBy(Math.min(Math.max(soon, Date.now()), Date.now() + 10 * RETRY));
  }

  // Whether the repository may still have what it just said it doesn't: a copy of it that is behind says so too. It is asked again after a minute, and then each time after as long as it has been. After a day it is so.
  #maybe(oid) {
    const now = Date.now();
    const { since = now } = this.sql.exec("SELECT since FROM refused WHERE oid = ?", oid).toArray()[0] ?? {};
    this.sql.exec("INSERT OR REPLACE INTO refused VALUES (?, ?, ?)", oid, since, Math.min(since + DAY, now + Math.max(RETRY, now - since)));
    return now - since < DAY;
  }

  async *#bodies(files) {
    for await (const [same, oid, body] of this.#byBlob(files, false)) for (const [path] of same) yield [path, oid, body];
  }

  // `some` is for search: what is damaged here comes from the repository again, what isn't there is null, and of one that is too long only the beginning comes.
  async *#byBlob(files, some) {
    const [paths, part] = [Map.groupBy(files, ([, oid]) => oid), this.#fact("part")];
    for await (const [oid, body] of this.repo.read(paths.keys(), (part || some) && (() => this.#remote()), some ? { most: 3 * LONGEST + 4, keeps: !part } : {})) {
      if (body === null && !some) throw new Error("A note is damaged");
      yield [paths.get(oid), oid, body];
    }
  }

  // Takes a damaged store's objects from the repository again, and puts the commits it doesn't have yet on top.
  async #mend(error) {
    if (error.code !== "NotFoundError") throw error;
    await this.#afresh();
  }
  // As after a try that failed, so that all of it comes.
  async #afresh() {
    this.#fact("taking", this.#fact("taking") ?? "0");
    await this.#rejoin();
  }

  // An interrupted attempt leaves objects to clear away, but must never count against loading the working partial copy.
  async #tryWhole(remote) {
    const { signal } = (this.#history = new AbortController());
    this.#fact("whole_tried", String(Date.now()));
    this.#fact("taking", this.#fact("taking") ?? "0");
    try {
      await this.ctx.storage.sync();
      signal.throwIfAborted();
      await this.#load({ ...remote, most: UNPACKED, signal }, null);
    } catch (error) {
      if (signal.aborted) return;
      // We just read the same head. Failing to download the history doesn't mean we can't save.
      return this.#failed("look", error);
    } finally {
      this.#history = null;
    }
    // All of it came and was too much, whatever GitHub says its size is. That seldom changes, so the next try is a month later.
    if (this.#fact("part")) this.#fact("whole_tried", String(Date.now() + 29 * DAY));
    await this.#settle();
  }

  // Takes everything from the repository, then puts what is in `again` on top, which `replay.gather` fills. Until all of it is here nothing changes, so a download that fails costs nothing.
  async #restore(from = null, replay = null) {
    // A stopped try can have left what is no longer there, so the next one takes everything and clears it away.
    const taking = this.#fact("taking");
    const stops = Number(taking);
    const loads = Number(this.#fact("loading"));
    if (taking !== null) from = null;
    if ((stops >= STOPS || loads >= LAST) && Date.now() - this.#fact("tried") < DAY) throw new Error(TOO_BIG);
    this.#fact("tried", String(Date.now()));
    const remote = await this.#remote();
    const github = this.#fact("github");
    this.#fact("taking", String(stops));
    const big = async () => { this.#fact("taking", String(stops + 1)); await this.ctx.storage.sync(); };
    const partial = github && (remote.part || this.#fact("part") || stops >= HALF || loads >= EARLY);
    try {
      // Count the attempt before the first download. Only a stop leaves the increment behind.
      if (github) {
        this.#fact("loading", String(loads + 1));
        await this.ctx.storage.sync();
      }
      await this.#load({ ...remote, part: partial, most: github ? UNPACKED : Infinity, big: github && big }, from, replay);
    } catch (error) {
      // It failed without being stopped, so it says nothing about how big it is.
      this.#fact("taking", String(stops));
      if (github) this.#fact("loading", String(loads));
      throw error;
    }
    await this.#carry();
  }

  async #load(remote, from, replay) {
    const { head, take, whole, part } = await this.repo.restore(remote, from);
    // An interrupted refill can leave only a prefix of the previously acknowledged history on GitHub. Never replace the rest with that prefix.
    let short = replay?.refill && head && !(await this.repo.has(replay.base, head));
    if (short && !(await this.repo.has(head, replay.base))) {
      // Someone put something else there first. Ours goes on top of that: what came after the last commit both have, or every note when they have none.
      from = replay.base = part ? null : await this.repo.shared(replay.base, head);
      replay.refill = null;
      short = false;
    }
    // The next push goes on with the rest.
    if (short && part) throw new Error("Only part of the history is back on GitHub");
    const empty = (!head || short) && replay && !part && Boolean(this.#fact("github"));
    if (!head && !empty && (await this.repo.head())) throw new Error("The repository is empty and this desk isn't");
    await this.repo.init();
    // What `replay.gather` needs can be damaged here, and not in the part that came.
    this.#parting = part;
    try {
      await replay?.gather();
    } finally {
      this.#parting = false;
    }
    // With only its newest commit here, the repository itself says which of ours it has.
    const landed = part && whole && head ? await this.repo.landed(remote, head, this.sql.exec("SELECT oid FROM again WHERE oid IS NOT NULL UNION SELECT oid FROM held").toArray().map(({ oid }) => oid)) : [];
    remote.signal?.throwIfAborted();
    this.ctx.storage.transactionSync(() => {
      // A recovered blob may still be the only copy, even when the rest of the old repository can go.
      const keep = whole && head ? this.sql.exec("SELECT blob FROM held WHERE superseded = 0").toArray().map(({ blob }) => blob) : [];
      take(empty ? replay.base : undefined, keep);
      // A lost push reply can leave exactly the same tip. Neither that nor the stored short version proves search still has the text.
      if (replay?.damaged.length) {
        for (const path of replay.damaged) this.sql.exec("DELETE FROM notes WHERE name = ?", path);
        this.sql.exec("INSERT INTO words (words) VALUES ('rebuild')");
        this.#fact("indexed", null);
      }
      for (const oid of landed) {
        this.sql.exec("DELETE FROM again WHERE oid = ?", oid);
        this.sql.exec("DELETE FROM held WHERE oid = ?", oid);
      }
      this.#fact("taking", null);
      if (this.#fact("github")) this.#fact("loading", null);
      // A history that was rewritten can be small enough by now, so that ends a month's wait.
      if (part && (whole || !this.#fact("whole_tried"))) this.#fact("whole_tried", String(Math.min(this.#fact("tried"), this.#fact("whole_tried") ?? Infinity)));
      if (!part && whole && this.#fact("part")) {
        this.#fact("part", null);
        this.#fact("whole_tried", null);
        // Even with the same head, the history can now say who changed each note.
        this.#fact("credited", null);
        this.#fact("indexed", "");
      }
      // How much there is of it when nothing is old.
      if (part && (whole || !this.#fact("part"))) this.#fact("part", String(this.repo.count()));
      if (head || empty) this.#fact("sent", empty ? null : head);
      // The last commit both had, for telling which of ours it has.
      if (this.#fact("open") !== "carry") this.#fact("both", from);
      // Left from a time that was stopped before anything was taken.
      if (!replay && this.#fact("open") !== "carry") this.sql.exec("DELETE FROM again WHERE oid IS NOT NULL");
      this.#fact("open", "carry");
    });
  }

  // Only the full blob name proves this is the text of that save. Search may already have a later edit of the same note.
  async #waitingText(path, blob) {
    try {
      for await (const [, body] of this.repo.read([blob])) return body;
    } catch (error) {
      if (error.code !== "NotFoundError") throw error;
    }
    const note = this.#note(path);
    return note && (await blobOf(note.body)) === blob ? note.body : null;
  }

  // When GitHub was emptied, only the suffix of unsent saves can be rebuilt as notes. Earlier commits must go back intact.
  async #refillBase() {
    const waiting = this.sql.exec("SELECT made FROM changes WHERE sent = 0 AND made IS NOT NULL").toArray();
    return this.repo.before(new Set(waiting.map(({ made }) => made)));
  }

  // The repository has commits this store doesn't, as after the store was put back to an earlier day. Takes the repository's, with the commits only this store has on top.
  async #rejoin() {
    const ours = await this.repo.head();
    let from = this.#fact("sent");
    const initial = !from && Boolean(this.#fact("github"));
    if (initial) from = await this.#refillBase();
    const replay = { base: from, refill: initial && from, damaged: [] };
    // Once what came is here, because that can have something that is damaged here.
    replay.gather = async () => {
      const news = await this.repo.after(replay.base, initial && !(from && !replay.refill));
      // Saves from before `made` was kept: each is the commit in the same place, when there are as many of both.
      for (const { path, ids } of this.sql.exec("SELECT path, json_group_array(id) AS ids FROM changes WHERE sent = 0 AND made IS NULL GROUP BY path").toArray()) {
        const [waiting, theirs] = [JSON.parse(ids).sort((a, b) => a - b), news.filter(({ oid, files }) => files.has(path) && !this.sql.exec("SELECT 1 FROM changes WHERE made = ? AND path = ?", oid, path).toArray().length)];
        if (waiting.length === theirs.length) for (const [i, { oid }] of theirs.entries()) this.sql.exec("UPDATE changes SET made = ? WHERE id = ?", oid, waiting[i]);
      }
      if (this.#fact("open") !== "carry") this.sql.exec("DELETE FROM again WHERE oid IS NOT NULL");
      const latest = new Map();
      for (const { oid, files } of news) {
        this.sql.exec("DELETE FROM again WHERE oid = ?", oid);
        for (const path of files.keys()) latest.set(path, oid);
      }
      // Before those of an earlier time that was stopped, which came after them.
      let id = (this.sql.exec("SELECT min(id) AS id FROM again").one().id ?? 0) - news.reduce((sum, { files }) => sum + files.size, 0);
      const skipped = new Map();
      for (const { oid, name, at, message, files, all } of news) for (const [path, [was, is]] of files) {
        const saved = this.sql.exec("SELECT name, at, CASE WHEN detached = 0 THEN change END AS change FROM changes WHERE made = ? AND path = ?", oid, path).toArray()[0] ?? (name ? null : this.sql.exec("SELECT name, at FROM changes WHERE path = ? AND sent = 0 ORDER BY id DESC LIMIT 1", path).toArray()[0]);
        const content = is && (await this.#waitingText(path, is));
        const current = latest.get(path) === oid;
        if (is && current && (content === null || this.#note(path)?.body !== content)) replay.damaged.push(path);
        if (is && content === null) {
          this.sql.exec("INSERT OR REPLACE INTO held (oid, path, was, blob, name, at, message, superseded) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", oid, path, was, is, saved?.name ?? name, saved?.at ?? at, message, current ? 0 : Date.now());
          if (!skipped.has(path)) skipped.set(path, []);
          skipped.get(path).push(oid);
          continue;
        }
        // The first intact change inherits the base of the skipped edits, even when a deletion and a new note follow it.
        for (const prior of skipped.get(path) ?? []) this.sql.exec("UPDATE held SET successor = ? WHERE oid = ? AND path = ?", oid, prior, path);
        skipped.delete(path);
        this.sql.exec("INSERT INTO again VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", id++, oid, path, was, content, (!all && saved?.change) || null, saved?.name ?? name, saved?.at ?? at, message);
      }
      // Ours can be made again on top of theirs, and then who saved what is read from the last commit both have.
      if (this.#fact("credited") === ours) this.#fact("credited", replay.base);
    };
    await this.#restore(from, replay);
    await this.#settle();
  }

  // Makes each of those commits again on what is there now. Safe to call again, when it was stopped anywhere.
  async #carry() {
    // Bind each missing edit to its successor's queue row before a conflict can rename the path. Two saves can have the same blob.
    const held = this.sql.exec("SELECT held.*, again.id AS next FROM held LEFT JOIN again ON again.oid = held.successor AND again.path = held.path ORDER BY held.rowid").toArray();
    // A push whose answer was lost, or one that was stopped halfway: it has these, whatever was changed there since.
    if (!held.length && !this.sql.exec("SELECT 1 FROM again LIMIT 1").toArray().length) return this.#fact("open", "1");
    const landed = await this.repo.all(this.#fact("both"));
    const base = held.length ? await this.repo.head() : null;
    for (const { oid, path, was, blob, name, at, message, superseded, successor, next } of held) {
      if (landed.has(oid)) {
        // On a restart, the local tip can include a replay made here but not yet sent.
        if (base === this.#fact("sent")) this.sql.exec("DELETE FROM held WHERE oid = ? AND path = ?", oid, path);
        else this.sql.exec("UPDATE held SET sending = 1 WHERE oid = ? AND path = ?", oid, path);
        continue;
      }
      // An edit to a note GitHub has since removed must not bring it back when the missing text turns up.
      const queued = this.sql.exec("SELECT id FROM again WHERE oid = ? AND path = ?", oid, path).toArray()[0];
      const removed = was && !(await this.repo.find(base, path)) && !this.sql.exec("SELECT 1 FROM again WHERE path = ?1 AND content IS NOT NULL AND (?2 IS NULL OR id < ?2) LIMIT 1", path, queued?.id ?? null).toArray().length;
      if (removed || superseded) {
        this.sql.exec("UPDATE held SET superseded = ?, sending = 0 WHERE oid = ? AND path = ?", superseded || Date.now(), oid, path);
        if (queued) this.sql.exec("DELETE FROM again WHERE id = ?", queued.id);
      } else {
        // A recovered save is itself a whole note, even if it began as an append and has since moved to another path.
        this.sql.exec("UPDATE changes SET detached = 1 WHERE made = ? AND path = ?", oid, path);
        if (queued) {
          this.sql.exec("UPDATE again SET change = NULL WHERE id = ?", queued.id);
          continue;
        }
        const content = await this.#waitingText(path, blob);
        if (content !== null) {
          this.sql.exec("INSERT INTO again (oid, path, was, content, name, at, message) VALUES (?, ?, ?, ?, ?, ?, ?)", oid, path, was, content, name, at, message);
          continue;
        }
      }
      // Keep the whole note across subsequent push races. Keep the original small change too, for recognizing a repeated request.
      if (next !== null) {
        this.sql.exec("UPDATE changes SET detached = 1 WHERE path = ? AND made = ?", path, successor);
        this.sql.exec("UPDATE again SET change = NULL WHERE id = ?", next);
      }
    }
    const skipped = Map.groupBy(held.filter((one) => one.next !== null && !landed.has(one.oid)), (one) => one.next);
    for (const { id } of this.sql.exec("SELECT id FROM again ORDER BY id").toArray()) {
      const { oid, path: from, was, content, change, name, at, message } = this.sql.exec("SELECT * FROM again WHERE id = ?", id).one();
      if (!landed.has(oid)) {
        const head = await this.repo.head();
        let now = await this.repo.find(head, from);
        let before = was;
        for (const parent of skipped.get(id)?.toReversed() ?? []) {
          if (before === now || before !== parent.blob) break;
          before = parent.was;
        }
        const [path, text] = await this.#fit(head, from, now, before, content, change);
        if (path !== from) now = await this.repo.find(head, path);
        // So that being stopped here doesn't make it twice, and what came after it follows it to its new name.
        if (text !== null) this.sql.exec("UPDATE again SET was = ?, content = ?, change = NULL WHERE id = ?", now, text, id);
        if (path !== from) {
          this.ctx.storage.transactionSync(() => {
            const later = "SELECT oid FROM again WHERE path = ?2 AND id > ?3";
            if (held.length) {
              this.sql.exec(`UPDATE changes SET path = ?1 WHERE path = ?2 AND made IN (SELECT oid FROM held WHERE path = ?2 AND successor IN (${later}))`, path, from, id);
              this.sql.exec(`UPDATE held SET path = ?1 WHERE path = ?2 AND (oid = ?4 OR oid IN (${later}) OR successor IN (${later}))`, path, from, id, oid);
            }
            this.sql.exec("UPDATE changes SET path = ?1 WHERE path = ?2 AND made IN (SELECT oid FROM again WHERE path = ?2 AND id >= ?3)", path, from, id);
            this.sql.exec("UPDATE again SET path = ? WHERE path = ? AND id >= ?", path, from, id);
          });
        }
        const stays = text === null ? now !== null && now !== before : now === (await blobOf(text));
        if (!stays && (text !== null || now)) await this.repo.commit([{ path, content: text }], message ?? "Keep notes the repository didn't have", { name, at });
        const made = text === null && stays ? null : await this.repo.head();
        this.sql.exec("UPDATE changes SET made = ? WHERE made = ? AND path = ?", made, oid, path);
        // Keep the link through every push race. A new commit here is not an acknowledgement from GitHub.
        if (held.length && made) this.sql.exec("UPDATE held SET oid = ?, was = ?, sending = 1 WHERE oid = ? AND path = ?", made, now, oid, path);
      }
      this.sql.exec("DELETE FROM again WHERE id = ?", id);
    }
    this.#fact("open", "1");
  }

  // Where a change goes and with what text, when the repository can have something newer by now: a small one is made to that, and any other is kept beside it.
  async #fit(head, path, now, was, content, change) {
    const wanted = content === null ? null : await blobOf(content);
    if (now === was || now === wanted || content === null) return [path, content];
    if (now && change) {
      let text;
      for await (const [, , body] of this.#bodies([[path, now]])) text = body;
      const next = changed(text, JSON.parse(change));
      if (next !== null) return [path, next];
    }
    const all = await this.repo.files(head);
    // Identical text elsewhere does not make that file ours to edit or remove.
    return [`${this.#free(path.slice(0, -3), (one) => all.has(`${one}.md`))}.md`, content];
  }

  // Where this desk's repository is and a key to it, both good for an hour.
  async #remote() {
    if (this.#token?.until > Date.now()) return this.#token;
    const late = new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("The repository took too long"), { name: "TimeoutError" })), 20_000));
    return (this.#token = await Promise.race([this.#open(), late]).catch((error) => { throw Object.assign(error, { step: "key" }); }));
  }

  async #open() {
    if (this.#fact("erased")) throw new Error("This desk was erased");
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

  // Saves straight after one another land faster than anyone further away can push, and would shut them out. So after a while of those, the next one waits until it has been quiet for a moment.
  async #room() {
    const quiet = Date.now() - this.#saved;
    if (quiet < ROOM && Date.now() - this.#run < ROOM) return;
    if (quiet < ROOM) await new Promise((done) => setTimeout(done, ROOM - quiet));
    this.#run = Date.now();
  }

  // True when the repository has every commit we could make. A save without its text waits separately.
  async #send() {
    // No search waits for a push, so what changed there comes first.
    if (this.#fact("github") && this.#fact("sent") !== (await this.repo.head()) && Date.now() - this.#looked > RETRY) await this.#look();
    // A failed look can leave only the first edits ready to push. Keep the retry for the rest.
    if (this.#fact("open") === "carry") await this.#wakeBy(Date.now() + RETRY);
    const head = await this.repo.head();
    if (this.#fact("sent") !== head) {
      const push = async () => {
        const from = this.#fact("sent");
        const refill = !from && this.#fact("github") ? await this.#refillBase() : undefined;
        this.#fact("sent", await this.repo.push(await this.#remote(), { from, refill }));
      };
      this.#sending = true;
      try {
        for (let tries = 1; ; tries += 1) {
          // A search can arrive while a damaged commit is being rebuilt between attempts.
          await this.#tell();
          const error = await push().then(() => null, (refused) => refused);
          if (!error) break;
          // Packing stops before GitHub can tell us it has moved on. Rebuild the waiting commits once, even if it hasn't.
          if (tries === 1 && error.code === "NotFoundError" && this.#fact("github")) {
            await this.#rejoin();
            continue;
          }
          // Someone else's change got there first, or it has nothing any more: take that in, and try again.
          // A repository that takes nothing from us refuses in the same way, and is as we left it.
          const was = this.#fact("sent");
          if (tries === TRIES || error.code !== "GitPushError" || !(await this.#look()) || this.#fact("sent") === was) throw error;
        }
      } catch (error) {
        return this.#failed("push", error);
      } finally {
        this.#sending = false;
      }
    }
    if (this.#fact("open") === "carry") return false;
    this.sql.exec("DELETE FROM held WHERE sending = 1");
    this.sql.exec("UPDATE changes SET sent = 1 WHERE sent = 0 AND NOT EXISTS (SELECT 1 FROM held WHERE oid = changes.made AND path = changes.path)");
    this.#fact("cut_off", null);
    this.sql.exec("DELETE FROM held WHERE superseded > 0 AND superseded <= ?", Date.now() - NAMED);
    if (!this.#fact("left") && !this.#due()) {
      // A lost text can still turn up here. The longer that takes, the less often this looks, down to once a day.
      const { since } = this.sql.exec("SELECT min(at) AS since FROM held WHERE superseded = 0").one();
      // Saves in the meantime don't put it off.
      let next = since === null ? null : Number(this.#fact("seek"));
      if (since !== null && next <= Date.now()) next = Date.now() + Math.min(DAY, Math.max(10 * RETRY, Date.now() - since));
      this.#fact("seek", next && String(next));
      await (next ? this.ctx.storage.setAlarm(next) : this.ctx.storage.deleteAlarm());
    }
    return true;
  }
}
