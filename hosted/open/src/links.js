// Private links: https://<this Worker>/mcp/<key> opens its person's tools with no sign-in. The key is all that opens it.
// A link with no name opens the whole desk. The one at desk.ouro.bot is kept that way, under `github:<id>`, which is too short and has a sign no key can have: only SignedIn (index.js) asks for it.
import { answer } from "./tools.js";

const sha256 = async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toHex();
// Lets a chat app that connects from its own web page use a link. "*" leaves out Authorization.
const ANY_PAGE = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": "*, Authorization", "access-control-expose-headers": "*", "access-control-max-age": "7200" };

/** The key in a private link's path, or undefined when the path isn't one. */
export const keyIn = (pathname) => /^\/mcp\/([\w-]{32,})$/.exec(pathname)?.[1];

// Who a key belongs to: their own place in the desk, and the one they share. Null for a key that is nobody's.
async function whose(env, key) {
  const found = await env.DB.prepare("SELECT links.name AS person, accounts.* FROM links JOIN accounts ON accounts.id = account WHERE code = ? AND closed = 0").bind(await sha256(key)).first();
  if (!found) return null;
  const { person, id, ours, created, last, name, github } = found;
  const [desk, own] = [{ id, link: Boolean(person) }, { ours, created, last, github: JSON.parse(github), byKey: true }];
  if (!person) return { account: { ...desk, ...own, name, whole: true }, spaces: [] };
  const { results } = await env.DB.prepare("SELECT name FROM links WHERE account = ? ORDER BY name").bind(id).all();
  return {
    account: { ...desk, ...own, name: person, root: `desks/${person}/` },
    spaces: [{ ...desk, handle: "_shared", title: name ?? "Shared notes", root: "_shared/", people: results.map((one) => ({ name: one.name, you: one.name === person })) }],
  };
}

export async function byLink(request, env, ctx, key) {
  const who = request.method === "OPTIONS" ? null : await whose(env, key);
  const reply = who ? await answer(request, env, ctx, who.account, async () => who.spaces) : new Response(null, { status: request.method === "OPTIONS" ? 204 : 404 });
  const open = new Response(reply.body, reply);
  for (const [name, value] of Object.entries(ANY_PAGE)) open.headers.set(name, value);
  return open;
}
