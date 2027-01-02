// Moving a desk to its owner's own GitHub, and back. They make an empty private repository there and choose it for "Desk by Ouro", which can open only what they choose.
import { count, visited } from "./accounts.js";
import { askGithub, chosen } from "./github.js";
import { ACCOUNT, back, button, escapeHtml, form, go, show } from "./html.js";
import { byPerson, toSignIn, whoIsHere } from "./signin.js";

export const GITHUB = "/github";
const again = button("Try again", "github");
const at = (env, { name }) => `<a href="${escapeHtml(`${env.GITHUB_URL}/${name}`)}">${escapeHtml(name)}</a>`;
const unchecked = "Desk couldn't check its repository just now. Try again in a minute.";

/** What the account page says about it. */
export async function whereItIs(env, { id, github }) {
  if (!github) return `<h2>Keep it on your own GitHub</h2><p>Only if you already use GitHub. Your desk then lives in a private repository of yours, and Claude works the same.</p>${form(ACCOUNT, [], button("Move to GitHub", "github", true))}`;
  const { reached, part, outgrown } = await env.DESK.getByName(id).reachable().catch((error) => { console.error(error); return {}; });
  if (reached === undefined) return `<h2>On your GitHub</h2><p>Your desk is kept in ${at(env, github)}. ${unchecked} If you took Desk off it, choose it again.</p>${form(ACCOUNT, [], button("Choose it again", "github", true))}`;
  return (
    `<h2>On your GitHub</h2><p>Your desk is kept in ${at(env, github)}. Whoever can open that can read your desk, and what they change there changes here too. ${part ? "We hold a copy of your notes, so that Claude can find them. Their earlier versions and your other files stay on GitHub. We can't move your desk while we have only part of it here." : `We hold a copy of all of it, so that Claude can find your notes.${outgrown ? " It has grown too big to be kept with us alone, so it stays there." : ""}`}</p>` +
    (reached ? "" : `<p><strong>Desk can't save there right now.</strong> Claude can still find your notes, and new ones wait here. Check that the repository is still there, private and not archived, and that nothing stops Desk by Ouro from changing its main branch. If you took Desk off it, choose it again.</p>`) +
    form(ACCOUNT, [], (reached ? "" : button("Choose it again", "github", true)) + (outgrown ? "" : button("Keep it with us again", "ours", true)))
  );
}

const choose = (env) => `<div class="ouro-button-row"><a class="ouro-button" href="${env.GITHUB_URL}/apps/${env.GITHUB_APP}/installations/new">Choose it on GitHub</a><a class="ouro-button ouro-button-secondary" href="${GITHUB}">I've already chosen it</a>${back}</div>`;

export function how(env, { github }, first = "") {
  if (github) return show("Choose it again", `<p>${first || `Give Desk by Ouro ${at(env, github)} again on GitHub. What's been waiting here then goes there.`}</p>${choose(env)}`);
  return show(
    "Move your desk to GitHub",
    `<p>${first || "Nothing moves until you say so at the end."}</p><ol><li><a href="${env.GITHUB_URL}/new?name=my-desk&amp;visibility=private" target="_blank" rel="noopener">Make a new repository</a>. Keep it private, and leave it empty: no README.</li><li>Come back here and choose it for Desk. Pick <strong>Only select repositories</strong>, then that one.</li></ol>${choose(env)}`,
  );
}

/** Where GitHub sends them back to: first when they have chosen a repository, then when they have said who they are. */
export async function fromGithub(request, env) {
  const here = await whoIsHere(request, env);
  if (!here) return toSignIn(env, null, undefined, ACCOUNT, { prompt: "login", person: byPerson(request) });
  const { searchParams } = new URL(request.url);
  if (!searchParams.has("state")) {
    const { state, headers } = await env.OAUTH_PROVIDER.beginUpstream(null, { data: { asked: GITHUB } });
    return go(askGithub(env, state), headers);
  }
  const { data, headers } = await env.OAUTH_PROVIDER.finishUpstream(request);
  if (data.asked !== GITHUB || !searchParams.has("code")) return how(env, here, "GitHub stopped before it finished, so nothing moved.");
  const theirs = await chosen(env, searchParams.get("code"));
  const desk = env.DESK.getByName(here.id);
  // The smallest and newest, because an empty one is what we look for, and the one the desk is in.
  const likely = theirs.filter(({ id }, number) => number < 10 || id === here.github?.id);
  const answers = await Promise.all(likely.map((one) => desk.fits(one).catch(() => null)));
  const fits = likely.filter((_one, number) => answers[number] === true);
  if (!fits.length && answers.includes(null)) return how(env, here, "Nothing moved. GitHub didn't let Desk look at what you chose, so try again in a minute.");
  if (answers.includes("part") && !fits.some(({ id }) => id === here.github?.id)) {
    const { read } = await desk.reachable({ readOnly: true }).catch((error) => { console.error(error); return {}; });
    return how(env, here, `Nothing moved. ${stays("to another one", read)}`);
  }
  if (!fits.length) return how(env, here, theirs.length ? `Nothing moved. ${theirs.length === 1 ? `${escapeHtml(theirs[0].name)} isn't` : "None of the repositories you chose is"} empty, and your desk needs one that is.` : "Nothing moved. Desk can't open a private repository of yours yet.");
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

export function askToMove(env, here, github, yes, headers) {
  if (here.github?.id === github.id) return show("Use it again?", `<p>Desk saves in ${at(env, github)} again, and sends what's been waiting.</p>${form(ACCOUNT, yes, button("Use it", "yes") + back)}`, { headers });
  return show(
    "Move your desk?",
    `<p>All your notes and their history go to ${at(env, github)}, and your desk is kept there from then on.</p><ul><li>Whoever can open that repository can read your desk and change it.</li><li>Claude works as it does now. For that, we still hold a copy of all of it.</li><li>Shared spaces stay with us.</li><li>You can move back later, unless your desk has grown too big for us to hold.</li></ul>${form(ACCOUNT, yes, button("Move it", "yes") + back)}`,
    { headers },
  );
}

function stays(where, read, whole) {
  const why = `${whole ? "Your desk is too big for us to hold all of it" : "We hold only part of your desk here"}, so we can't move it ${where}.`;
  if (read === undefined) return `${why} ${unchecked}`;
  if (read) return `${why} Desk can still read its repository on GitHub.`;
  return `${why} Desk can't reach its repository right now. Claude can still find your notes, and new ones wait here. Let Desk into that repository again${whole ? ", or into a new, empty one" : ""}.`;
}
/** Moves the desk to `github`, or back to us when that is null. */
export async function move(env, person, github) {
  const moved = await env.DESK.getByName(person.id).move(github).catch((error) => { console.error(error); return null; });
  if (moved?.stays) return show("Nothing moved", `<p>${stays(github ? "to another one" : "back to us", moved.read, moved.stays === "whole")}</p>${form(ACCOUNT, [], (moved.read ? "" : button("Choose it on GitHub", "github")) + back)}`, { status: 409 });
  await count(env, person.ours, moved ? (github ? "moved_to_github" : "moved_back") : "move_failed");
  // A desk that was just moved is in use, so the five-minute job looks there.
  if (moved) await visited(env, person).catch(console.error);
  if (moved) return go(`${ACCOUNT}?${github ? "moved" : "back"}${moved.read ? "" : "&behind"}`);
  return show("Nothing moved", `<p>Your desk is still where it was, with everything on it. ${moved === false ? "That repository isn't empty any more." : `Something went wrong on the way${github ? " to GitHub" : ""}.`}</p>${form(ACCOUNT, [], (github ? again : button("Try again", "ours")) + back)}`, { status: moved === false ? 409 : 503 });
}
