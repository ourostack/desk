// The page where someone takes a copy of their desk, moves it to GitHub (move.js), adds a second way in, signs out everywhere or deletes it. A person does these here, so that nothing written in a note can.
import { addWay, closeDesk, code, count, keepOneWay, noDeskYet, opens, signOut, waysIn, whyNot } from "./accounts.js";
import { ACCOUNT, back, button, escapeHtml, form, go, named, show } from "./html.js";
import { askToMove, how, move, whereItIs } from "./move.js";
import { byPerson, FORGET, toSignIn, whoIsHere } from "./signin.js";
import { spacesOf } from "./spaces.js";

const DOWNLOAD = button("Download a copy", "copy", true);
const READY = 5 * 60_000;
// What a page shown after signing in lets its buttons do, for as long as READY.
const pass = async (env, desk, step, way = "", at = Date.now()) => ({ step, way, at, proof: await code(env, `${step} ${desk}.${at}.${way}`) });
const passes = async (env, desk, { step, way, at, proof }) => Date.now() - at < READY && proof === (await pass(env, desk, step, way, at)).proof;

export async function account(request, env) {
  const { pathname, origin, searchParams } = new URL(request.url);
  const post = request.method === "POST";
  // A form on someone else's site can't press our buttons.
  const pressed = post && request.headers.get("origin") === origin ? await request.formData() : new FormData();
  const person = await whoIsHere(request, env);
  if (pressed.has("here")) return show("You're signed out here", `<p>Claude can still open your desk wherever it's connected.</p><p><a class="ouro-button ouro-button-secondary" href="${ACCOUNT}">Sign in again</a></p>`, { headers: new Headers({ "set-cookie": FORGET }) });
  // They may have pressed Delete twice, and the first press did it.
  if (!person && pressed.has("yes")) return show("You're signed out of this page", `<p>If you just deleted your desk, it's being erased. If not, nothing changed, so sign in and try again.</p>${form(ACCOUNT, [], button("Sign in"))}`);
  if (!person) return ["add", "one", "copy", "github", "ours", "delete"].some((one) => pressed.has(one)) ? signInFirst() : toSignIn(env, null, undefined, ACCOUNT, { prompt: "login", person: byPerson(request) });
  if (pathname === `${ACCOUNT}/desk.zip`) {
    const link = { ...Object.fromEntries(searchParams), step: "copy" };
    return (await passes(env, person.id, link)) ? copy(env, person) : show("This download has run out", `<p>It works for five minutes. Ask for another one.</p>${form(ACCOUNT, [], DOWNLOAD + back)}`, { status: 410 });
  }
  // This page can have been left open on a computer other people use, so whatever could cost someone their desk, or hand over all of it, asks them to sign in once more. It says what will happen after that, so that nobody can leave the sign-in page waiting for its owner to finish something they never asked for.
  if (pressed.has("yes")) return agreed(env, person, Object.fromEntries(pressed));
  const again = (step) => toSignIn(env, null, undefined, ACCOUNT, { change: { desk: person.id, step }, prompt: "login" });
  if (pressed.has("add")) return again("new");
  if (pressed.has("one")) return again("keep");
  if (pressed.has("copy")) return again("copy");
  if (pressed.has("out")) {
    await signOut(env, person);
    return show("You're signed out everywhere", "<p>To use your desk again, open Claude's connector settings, find Desk and press <strong>Connect</strong>.</p>");
  }
  if (pressed.has("delete")) return again("delete");
  if (pressed.has("github")) return how(env, person);
  if (pressed.has("ours")) return move(env, person, null);
  const behind = searchParams.has("behind") && " Where it was before couldn't be read, so anything changed only there isn't here. Check that before you delete that repository.";
  return whole(env, person, searchParams.has("moved") ? `Done. Your desk is on GitHub now.${behind || ""}` : searchParams.has("back") ? `Done. We keep your desk again.${behind || " The repository on GitHub is still there, so delete it there if you don't want it."}` : searchParams.has("added") ? "Done. That way opens this desk too now." : searchParams.has("one") ? "Done. Only the way you just used signs in here now. Claude is still connected." : "");
}

// Otherwise the new way they are about to use would open, or make, another desk.
const signInFirst = (headers) => show("Sign in again first", `<p>It's been a while, so we signed you out of this page. Sign in the way you already do, then try again.</p>${form(ACCOUNT, [], button("Sign in"))}`, { headers });

async function whole(env, person, done) {
  const [ways, where] = await Promise.all([waysIn(env, person), whereItIs(env, person)]);
  return show(
    "Your desk",
    (done && `<p class="ouro-lede">${done}</p>`) +
      `<h2>Take a copy</h2><p>Every note as a file you can read, with your desk's history. Notes in shared spaces aren't in it.</p>${form(ACCOUNT, [], DOWNLOAD)}` +
      `<h2>Another way in</h2><p>${ways === 1 ? "You have one way to sign in. Add Apple or another email address, so you can still get in if you lose it." : `You have ${ways} ways to sign in. If you lost one, or added one by mistake, keep only one: you'll sign in with the one to keep. The others' Ouro sign-ins are deleted a few days later, unless you use them for something else from Ouro or we can't tell whether you do.`}</p><p>To add one, sign in the new way first, then the way you do now. For an address Ouro hasn't seen, choose Create one.</p>${form(ACCOUNT, [], button("Add a way to sign in", "add", true) + (ways > 1 ? button("Keep only one", "one", true) : ""))}` +
      `<h2>Lost a phone or computer?</h2><p>Sign out everywhere, and Claude can't open your desk until you connect it again. Your notes stay.</p>${form(ACCOUNT, [], button("Sign out everywhere", "out", true))}` +
      `<h2>On a shared computer?</h2><p>This page stays signed in for an hour. Claude isn't affected.</p>${form(ACCOUNT, [], button("Sign out here", "here", true))}` +
      where +
      `<h2>Delete your desk</h2><p>You'll sign in again, and see what goes before anything does.</p>${form(ACCOUNT, [], button("Delete my desk", "delete", true))}`,
  );
}

async function copy(env, person) {
  const files = await env.DESK.getByName(person.id).copy({ known: person.sent });
  await count(env, person.ours, "downloaded");
  return new Response(files, { headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="Desk.zip"', "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

/** `yes` is what the button sends. */
async function askFirst(env, person, yes, headers) {
  const spaces = await spacesOf(env, person);
  const titles = (those) => those.map(({ title }) => escapeHtml(title)).join(", ");
  const [alone, shared] = [spaces.filter(({ people }) => people.length === 1), spaces.filter(({ people }) => people.length > 1)];
  return show(
    "Delete your desk?",
    `<p>All its notes and their history are erased today. This can't be undone, so download a copy first if you might want them.</p><ul>` +
      (alone.length ? `<li>Erased too, because only you are in it: ${titles(alone)}.</li>` : "") +
      (shared.length ? `<li>You leave ${titles(shared)}. What's there stays with the others, with your name on what you wrote.</li>` : "") +
      `<li>Your Ouro sign-in, which holds your email address, is deleted a few days later, unless you use it for something else from Ouro or we can't tell whether you do.</li>` +
      (person.github ? `<li>${escapeHtml(person.github.name)} stays on GitHub. If you don't want it, delete it there.</li>` : "") +
      `<li>Copies in our provider's backups go later.</li></ul>` +
      form(ACCOUNT, yes, DOWNLOAD + button("Delete my desk", "yes") + back),
    { headers },
  );
}

/** They signed in, saw what `step` does, and pressed its button. */
async function agreed(env, person, asked) {
  if (!(await passes(env, person.id, asked))) return show("That took a while", `<p>So nothing changed. For safety, that page works for five minutes.</p>${form(ACCOUNT, [], button("Sign in and try again", { delete: "delete", keep: "one", add: "add", github: "github" }[asked.step] ?? "again") + back)}`, { status: 410 });
  if (asked.step === "delete") return remove(env, person);
  if (!asked.way) return go(ACCOUNT);
  const way = JSON.parse(asked.way);
  if (asked.step === "github") return move(env, person, way);
  if (asked.step === "keep") {
    await keepOneWay(env, person, way);
    return go(`${ACCOUNT}?one`);
  }
  // Pressing twice adds it once.
  return (await addWay(env, person, way)) || (await opens(env, person, way)) ? go(`${ACCOUNT}?added`) : ((await refuse(env, person, way)) ?? failed());
}

async function remove(env, person) {
  await closeDesk(env, person);
  return show("Your desk is being deleted", "<p>Claude can't open it any more, and it's erased within the hour. You can remove Desk from Claude's connector settings.</p>");
}

/** What someone sees when their account page, or something on it, fails. */
export const failed = (headers) => show("That didn't work", `<p>Something went wrong on our side. Your account page shows how things are now.</p><p><a class="ouro-button" href="${ACCOUNT}">Open your account page</a></p>`, { status: 503, headers });

/** What happens after someone signs in for a `step` that needs it: in the `new` way they are adding, and otherwise as they already do. `way` is the one to `add`, or the repository on `github`. */
export async function signedInFor(request, env, person, { desk, step, way }, headers) {
  const here = await whoIsHere(request, env);
  if (!here) return signInFirst(headers);
  if (here.id !== desk) return go(ACCOUNT, headers);
  await count(env, here.ours, "signed_in");
  if (step === "new") {
    const refused = await refuse(env, here, person, headers);
    if (refused) return refused;
    await noDeskYet(env, person);
    return oneMore(env, "One more step", "", desk, person, headers);
  }
  if (!(await opens(env, here, person))) {
    if (step === "add") return oneMore(env, "That doesn't open this desk", "So nothing changed. ", desk, way, headers);
    return show("That doesn't open this desk", `<p>So nothing changed. Sign in with one you already use here.</p>${form(ACCOUNT, [], button("Try again", step === "keep" ? "one" : step) + back)}`, { status: 409, headers });
  }
  if (step === "copy") {
    const { at, proof } = await pass(env, desk, step);
    const file = `${ACCOUNT}/desk.zip?${new URLSearchParams({ at, proof })}`;
    return show("Your copy is ready", `<p>It has all your notes, so keep it somewhere only you can open. This page works for five minutes. On a shared computer, sign out on your account page when you're done.</p><div class="ouro-button-row"><a class="ouro-button" href="${escapeHtml(file)}">Download</a>${back}</div>`, { headers });
  }
  if (step === "delete") return askFirst(env, here, Object.entries(await pass(env, desk, step)), headers);
  if (step === "github") return askToMove(env, here, way, Object.entries(await pass(env, desk, step, JSON.stringify(way))), headers);
  const { tid, oid, email } = step === "keep" ? person : way;
  const yes = Object.entries(await pass(env, desk, step, JSON.stringify({ tid, oid, email })));
  return step === "keep"
    ? show("Keep only one way in?", `<p>From then on only ${named(person, "the way you just used")} opens this desk. Every other way you've added stops working.</p>${form(ACCOUNT, yes, button("Keep only this one", "yes") + back)}`, { headers })
    : show("Add this way in?", `<p>Whoever signs in with ${named(way, "the Apple sign-in you're adding")} can then open this desk, read all of it and change it. If you didn't ask for this, go back.</p>${form(ACCOUNT, yes, button("Add it", "yes") + back)}`, { headers });
}

/** Asks them to sign in as they already do, to add `way`. Last, so that this page is no use to anyone who can't already open the desk. */
async function oneMore(env, title, first, desk, way, headers) {
  const next = await env.OAUTH_PROVIDER.beginUpstream(null, { data: { change: { desk, step: "add", way } }, headers });
  return show(title, `<p>${first}To show this desk is yours, sign in the way you already open it. Then you can add ${named(way, "the new way")}.</p>${form(`/start?state=${encodeURIComponent(next.state)}`, [], button("Continue") + back)}`, { headers: next.headers });
}

/** The page for a sign-in that can't be another way in to the desk, or null when it can. */
async function refuse(env, here, way, headers) {
  const again = (words) => `<p>${words}</p>${form(ACCOUNT, [], button("Try another", "add") + back)}`;
  switch (await whyNot(env, here, way)) {
    case "same":
      return show("You already sign in that way", again("Choose the other one: Apple if you use your email, or a different email address."), { headers });
    case "other":
      return show("That opens another desk", again("It already has a desk of its own, so it can't open this one too. Nothing changed on either desk."), { status: 409, headers });
  }
  return null;
}
