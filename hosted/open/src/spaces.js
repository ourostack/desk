// Shared spaces: who is in which, and invitations. A space's notes are in a desk of its own (desk.js), opened only for someone in `members`.
import { code, count, NEW_DESKS, timesToday } from "./accounts.js";

const WEEK = 7 * 86_400_000;
export const MOST = 20;
const plain = (words) => words.replace(/[\p{C}\s]+/gu, " ").trim();
const slugOf = (title) => title.normalize("NFKD").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 30).replace(/-$/, "") || "space";

/** The spaces `account` is in, oldest first, each with everyone in it. */
export async function spacesOf(env, { id }) {
  const { results } = await env.DB.prepare(
    "SELECT spaces.*, them.account AS member, accounts.name AS person FROM members AS mine JOIN spaces ON spaces.id = mine.space JOIN members AS them ON them.space = spaces.id JOIN accounts ON accounts.id = them.account WHERE mine.account = ? AND spaces.closed = 0 ORDER BY mine.joined, spaces.id, them.joined",
  ).bind(id).all();
  const spaces = new Map();
  for (const { member, person, ...space } of results) {
    if (!spaces.has(space.id)) spaces.set(space.id, { ...space, people: [] });
    spaces.get(space.id).people.push({ account: member, name: person ?? "Someone", you: member === id, keeper: member === space.keeper });
  }
  return [...spaces.values()];
}

/** Those of `spaces` that Claude or a person can mean by `name`: the one with that handle, or all with that title. */
export function spacesCalled(spaces, name) {
  const exact = spaces.find(({ handle }) => handle === name.trim());
  return exact ? [exact] : spaces.filter(({ title }) => title.toLowerCase() === plain(name).toLowerCase());
}

/** Makes a space with only `account` in it, or answers `{ refused }`: `today` or `ever`, for too many. */
export async function makeSpace(env, account, title) {
  // Each can hold as much as a desk, so a script gets no more of them in a day than it gets desks, and no more than MOST at all.
  if ((await timesToday(env, `spaces ${account.id}`)) > NEW_DESKS) return { refused: "today" };
  const id = crypto.randomUUID();
  const handle = `${slugOf(title)}-${crypto.randomUUID().slice(0, 8)}`;
  // Counted inside the insert, so two at once can't both be the last. One that is closed counts until it is erased.
  const [made] = await env.DB.batch([
    env.DB.prepare("INSERT INTO spaces (id, handle, title, maker, keeper) SELECT ?1, ?2, ?3, ?4, ?4 WHERE (SELECT count(*) FROM spaces WHERE maker = ?4) < ?5").bind(id, handle, plain(title) || "Shared notes", account.id, MOST),
    env.DB.prepare("INSERT INTO members SELECT id, maker, ? FROM spaces WHERE id = ?").bind(Date.now(), id),
  ]);
  if (!made.meta.changes) return { refused: "ever" };
  await count(env, account.ours, "space_made");
  return (await spacesOf(env, account)).find((space) => space.id === id);
}

/** Keeps what the people they share with will see them as. Answers false when there is nothing to see. */
export async function callMe(env, account, name) {
  const shown = plain(name).slice(0, 40).trim();
  if (shown) await env.DB.prepare("UPDATE accounts SET name = ? WHERE id = ?").bind(shown, account.id).run();
  return Boolean(shown);
}

const hidden = (env, invitation) => code(env, `invitation ${invitation}`);

/** Makes an invitation, good once and for a week, and returns what its link holds, or null when `account` no longer looks after the space. */
export async function invite(env, account, { id }) {
  const invitation = crypto.getRandomValues(new Uint8Array(24)).toBase64({ alphabet: "base64url" });
  const { meta } = await env.DB.prepare("INSERT INTO invitations (code, space, ends) SELECT ?, id, ? FROM spaces WHERE id = ? AND keeper = ? AND closed = 0").bind(await hidden(env, invitation), Date.now() + WEEK, id, account.id).run();
  if (!meta.changes) return null;
  await count(env, account.ours, "invitation_made");
  return invitation;
}

/** What an invitation is for, `{ id, handle, title, used, from }`, or null when it has ended or was cancelled. */
export async function invitedTo(env, invitation) {
  return env.DB.prepare(
    "SELECT spaces.id, handle, title, used, accounts.name AS \"from\" FROM invitations JOIN spaces ON spaces.id = space JOIN accounts ON accounts.id = keeper WHERE code = ? AND ends > ? AND spaces.closed = 0",
  ).bind(await hidden(env, invitation), Date.now()).first();
}

/** Uses up an invitation to put `account` in its space. Answers false when someone else used it first. */
export async function join(env, account, invitation) {
  const invited = await hidden(env, invitation);
  const [added] = await env.DB.batch([
    env.DB.prepare("INSERT INTO members SELECT space, ?, ? FROM invitations JOIN spaces ON spaces.id = space WHERE code = ? AND ends > ? AND used = 0 AND closed = 0").bind(account.id, Date.now(), invited, Date.now()),
    env.DB.prepare("UPDATE invitations SET used = 1 WHERE code = ?").bind(invited),
  ]);
  if (added.meta.changes) await count(env, account.ours, "space_joined");
  return Boolean(added.meta.changes);
}

export const waiting = async (env, { id }) => (await env.DB.prepare("SELECT count(*) AS n FROM invitations WHERE space = ? AND ends > ? AND used = 0").bind(id, Date.now()).first()).n;
export const uninvite = (env, { id }) => env.DB.prepare("DELETE FROM invitations WHERE space = ? AND used = 0").bind(id).run();

/** Takes `account` out of a space. `erase` is what they agreed to: true when they were the last one. When that isn't so any more, because someone joined or left meanwhile, nothing changes and this answers false. Its invitations go too, since that person may hold one. The space passes to whoever joined first, and closes when nobody is left. */
export async function takeOut(env, { id }, account, erase) {
  const [gone] = await env.DB.batch([
    env.DB.prepare("DELETE FROM members WHERE space = ?1 AND account = ?2 AND ?3 = NOT EXISTS (SELECT 1 FROM members WHERE space = ?1 AND account <> ?2)").bind(id, account, erase ? 1 : 0),
    env.DB.prepare("DELETE FROM invitations WHERE space = ?1 AND NOT EXISTS (SELECT 1 FROM members WHERE space = ?1 AND account = ?2)").bind(id, account),
    env.DB.prepare("UPDATE spaces SET keeper = (SELECT account FROM members WHERE space = ?1 ORDER BY joined LIMIT 1) WHERE id = ?1 AND keeper = ?2 AND EXISTS (SELECT 1 FROM members WHERE space = ?1)").bind(id, account),
    env.DB.prepare("UPDATE spaces SET closed = 1 WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM members WHERE space = ?1)").bind(id),
  ]);
  return Boolean(gone.meta.changes);
}

/** Erases every desk its owner deleted: takes them out of their spaces, erases their notes, and leaves only which Ouro sign-ins to delete. */
export async function eraseClosed(env, oauth) {
  // A minute later, so nothing they had already asked for can still add to it.
  const { results } = await env.DB.prepare("SELECT id, ours FROM accounts WHERE closed BETWEEN 1 AND ? ORDER BY random() LIMIT 50").bind(Date.now() - 60_000).all();
  await Promise.all(results.map(async ({ id, ours }) => {
    for (const space of await spacesOf(env, { id })) if (!(await takeOut(env, space, id, space.people.length === 1))) throw new Error("Someone joined or left meanwhile");
    await env.DESK.getByName(id).erase();
    for (const { id: grant } of (await oauth.listUserGrants(id)).items) await oauth.revokeGrant(grant, id);
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO leaving SELECT tenant, person, ? FROM ways_in WHERE account = ?").bind(Date.now(), id),
      env.DB.prepare("DELETE FROM ways_in WHERE account = ?").bind(id),
      env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id),
    ]);
    await count(env, ours, "desk_deleted");
  }).map((erasing) => erasing.catch(console.error)));
}

/** Erases every space that nobody is in any more. */
export async function eraseEmpty(env) {
  const { results } = await env.DB.prepare("SELECT id FROM spaces WHERE closed = 1 ORDER BY random() LIMIT 50").all();
  // One that fails is tried again next time, and doesn't hold up the others.
  await Promise.all(results.map(async ({ id }) => {
    await env.DESK.getByName(id).erase();
    await env.DB.prepare("DELETE FROM spaces WHERE id = ?").bind(id).run();
  }).map((erasing) => erasing.catch(console.error)));
}
