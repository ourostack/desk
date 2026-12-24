// Moving a desk to its owner's own GitHub, and back. They make an empty private repository there and choose it for "Desk by Ouro", which can open only what they choose.
import { ACCOUNT } from "./account.js";
import { count } from "./accounts.js";
import { askGithub, chosen } from "./github.js";
import { button, escapeHtml, form, go, show } from "./html.js";
import { toSignIn, whoIsHere } from "./signin.js";

export const GITHUB = "/github";
const back = `<a class="ouro-button ouro-button-secondary" href="${ACCOUNT}">Go back</a>`;
const again = button("Try again", "github");
const at = (env, { name }) => `<a href="${escapeHtml(`${env.GITHUB_URL}/${name}`)}">${escapeHtml(name)}</a>`;

/** What the account page says about it. */
export async function whereItIs(env, { id, github }) {
  if (!github) return `<h2>Keep it on your own GitHub</h2><p>Only if you already use GitHub. Your desk then lives in a private repository of yours, and Claude works the same.</p>${form(ACCOUNT, [], button("Move to GitHub", "github", true))}`;
  const reachable = await env.DESK.getByName(id).reachable().catch(() => false);
  return (
    `<h2>On your GitHub</h2><p>Your desk is kept in ${at(env, github)}. Whoever can open that can read your desk, and what they change there changes here too.</p>` +
    (reachable ? "" : `<p><strong>We can't reach it right now.</strong> Claude can still find your notes, and new ones wait here. Check that the repository is still there, private and under 50 MB, and that Desk by Ouro may use it. If you took Desk off it, choose it again.</p>`) +
    form(ACCOUNT, [], (reachable ? "" : button("Choose it again", "github", true)) + button("Keep it with us again", "ours", true))
  );
}

export const how = (env, first = "") =>
  show(
    "Move your desk to GitHub",
    `${first && `<p class="ouro-lede">${first}</p>`}<ol><li><a href="${env.GITHUB_URL}/new?name=my-desk&amp;visibility=private" target="_blank" rel="noopener">Make a new repository</a>. Keep it private, and leave it empty: no README.</li><li>Come back here and choose it for Desk. Pick <strong>Only select repositories</strong>, then that one.</li></ol><div class="ouro-button-row"><a class="ouro-button" href="${env.GITHUB_URL}/apps/${env.GITHUB_APP}/installations/new">Choose it on GitHub</a><a class="ouro-button ouro-button-secondary" href="${GITHUB}">I've already chosen it</a>${back}</div><p>Nothing moves until you say so at the end.</p>`,
  );

/** Where GitHub sends them back to: first when they have chosen a repository, then when they have said who they are. */
export async function fromGithub(request, env) {
  const here = await whoIsHere(request, env);
  if (!here) return toSignIn(env, null, undefined, ACCOUNT, { prompt: "login" });
  const { searchParams } = new URL(request.url);
  if (!searchParams.has("state")) {
    const { state, headers } = await env.OAUTH_PROVIDER.beginUpstream(null, { data: { asked: GITHUB } });
    return go(askGithub(env, state), headers);
  }
  const { data, headers } = await env.OAUTH_PROVIDER.finishUpstream(request);
  if (data.asked !== GITHUB || !searchParams.has("code")) return how(env, "GitHub stopped before it finished, so nothing moved.");
  const theirs = await chosen(env, searchParams.get("code"));
  const desk = env.DESK.getByName(here.id);
  const fits = (await Promise.all(theirs.slice(0, 10).map(async (one) => ({ one, fits: await desk.fits(one).catch(() => false) })))).filter((one) => one.fits).map(({ one }) => one);
  if (!fits.length) return how(env, theirs.length ? `Nothing moved. ${theirs.length === 1 ? `${escapeHtml(theirs[0].name)} isn't` : "None of the repositories you chose is"} empty, and your desk needs one that is.` : "Nothing moved. Desk can't open a private repository of yours yet.");
  const next = await env.OAUTH_PROVIDER.beginUpstream(null, { data: { desk: here.id, repositories: fits }, headers });
  return show(
    fits.length === 1 ? "Move it here?" : "Which one?",
    `<p>${fits.length === 1 ? `Desk can use ${at(env, fits[0])}. ` : ""}You'll sign in once more, and see what changes before anything moves.</p>${form(`/start?state=${encodeURIComponent(next.state)}`, [], fits.map(({ name }, number) => button(`Use ${name}`, "repository", false, String(number))).join("") + back)}`,
    { headers: next.headers },
  );
}

/** They chose one, so they sign in once more: whoever can open that repository can read the desk from then on. */
export function use(env, { desk, repositories }, number, headers) {
  const way = repositories[number];
  return way ? toSignIn(env, null, headers, ACCOUNT, { change: { desk, step: "github", way }, prompt: "login" }) : go(ACCOUNT, headers);
}

export const askToMove = (env, github, yes, headers) =>
  show(
    "Move your desk?",
    `<p>All your notes and their history go to ${at(env, github)}, and we erase our copy. From then on:</p><ul><li>Whoever can open that repository can read your desk and change it.</li><li>Claude works as it does now, so we still keep a working copy for it.</li><li>Shared spaces stay with us.</li><li>You can move back whenever you like.</li></ul>${form(ACCOUNT, yes, button("Move it", "yes") + back)}`,
    { headers },
  );

/** Moves the desk to `github`, or back to us when that is null. */
export async function move(env, person, github) {
  const moved = await env.DESK.getByName(person.id).move(github).catch((error) => { console.error(error); return null; });
  await count(env, person.ours, moved ? (github ? "moved_to_github" : "moved_back") : "move_failed");
  if (moved) return go(`${ACCOUNT}?${github ? "moved" : "back"}`);
  return show("Nothing moved", `<p>Your desk is still where it was, with everything on it. ${moved === false ? "That repository isn't empty any more." : `Something went wrong on the way${github ? " to GitHub" : ""}.`}</p>${form(ACCOUNT, [], (github ? again : button("Try again", "ours")) + back)}`, { status: moved === false ? 409 : 503 });
}
