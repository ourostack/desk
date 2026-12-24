// The page where someone takes a copy of their desk, adds a second way in, signs out everywhere or deletes it. A person does these here, so that nothing written in a note can.
import { addWay, closeDesk, count, keepOneWay, signOut, waysIn } from "./accounts.js";
import { button, escapeHtml, form, go, show } from "./html.js";
import { toSignIn, whoIsHere } from "./signin.js";
import { spacesOf } from "./spaces.js";

export const ACCOUNT = "/account";
const back = `<a class="ouro-button ouro-button-secondary" href="${ACCOUNT}">Go back</a>`;
const DOWNLOAD = `<a class="ouro-button ouro-button-secondary" href="${ACCOUNT}/desk.zip">Download a copy</a>`;

export async function account(request, env) {
  const { pathname, origin, searchParams } = new URL(request.url);
  const post = request.method === "POST";
  // A form on someone else's site can't press our buttons.
  const pressed = post && request.headers.get("origin") === origin ? await request.formData() : new FormData();
  const person = await whoIsHere(request, env);
  if (!person) return pressed.has("add") || pressed.has("one") ? signInFirst() : toSignIn(env, null, undefined, ACCOUNT, { prompt: "login" });
  if (pathname === `${ACCOUNT}/desk.zip`) return copy(env, person);
  if (pressed.has("add")) return toSignIn(env, null, undefined, ACCOUNT, { change: { desk: person.id } });
  if (pressed.has("one")) return toSignIn(env, null, undefined, ACCOUNT, { change: { desk: person.id, keep: true }, prompt: "login" });
  if (pressed.has("out")) {
    await signOut(env, person);
    return show("You're signed out everywhere", "<p>To use your desk again, open Claude's connector settings, find Desk and press <strong>Connect</strong>.</p>");
  }
  if (pressed.has("delete")) return pressed.has("sure") ? remove(env, person) : askFirst(env, person);
  return whole(env, person, searchParams.has("added") ? "Done. Both ways now open this desk." : searchParams.has("one") ? "Done. From now on, only the way you just used signs in here. Claude stays connected until you sign out everywhere." : "");
}

// Otherwise the new way they are about to use would open, or make, another desk.
const signInFirst = (headers) => show("Sign in again first", `<p>It's been a while, so we signed you out of this page. Sign in the way you already do, then try again.</p>${form(ACCOUNT, [], button("Sign in"))}`, { headers });

async function whole(env, person, done) {
  const ways = await waysIn(env, person);
  return show(
    "Your desk",
    (done && `<p class="ouro-lede">${done}</p>`) +
      `<h2>Take a copy</h2><p>Every note as a file you can read, with your desk's history. Notes in shared spaces aren't in it.</p><div class="ouro-button-row">${DOWNLOAD}</div>` +
      `<h2>Another way in</h2><p>${ways === 1 ? "You have one way to sign in. Add Apple or another email address, so you can still get in if you lose it." : `You have ${ways} ways to sign in. If you lost one, or added one by mistake, keep only one: you'll sign in with the one to keep. The others' Ouro sign-ins are deleted, unless you use them for something else from Ouro.`}</p>${form(ACCOUNT, [], button("Add a way to sign in", "add", true) + (ways > 1 ? button("Keep only one", "one", true) : ""))}` +
      `<h2>Lost a phone or computer?</h2><p>Sign out everywhere, and Claude can't open your desk until you connect it again. Your notes stay.</p>${form(ACCOUNT, [], button("Sign out everywhere", "out", true))}` +
      `<h2>Delete your desk</h2><p>We'll ask once more before anything goes.</p>${form(ACCOUNT, [], button("Delete my desk", "delete", true))}`,
  );
}

async function copy(env, person) {
  const files = await env.DESK.getByName(person.id).copy({ known: person.sent });
  await count(env, person.ours, "downloaded");
  return new Response(files, { headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="Desk.zip"', "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

async function askFirst(env, person) {
  const spaces = await spacesOf(env, person);
  const titles = (those) => those.map(({ title }) => escapeHtml(title)).join(", ");
  const [alone, shared] = [spaces.filter(({ people }) => people.length === 1), spaces.filter(({ people }) => people.length > 1)];
  return show(
    "Delete your desk?",
    `<p>All its notes and their history are erased today. This can't be undone, so download a copy first if you might want them.</p><ul>` +
      (alone.length ? `<li>Erased too, because only you are in it: ${titles(alone)}.</li>` : "") +
      (shared.length ? `<li>You leave ${titles(shared)}. What's there stays with the others.</li>` : "") +
      `<li>Your Ouro sign-in, which holds your email address, is deleted too, unless you use it for something else from Ouro.</li>` +
      `<li>Copies in our provider's backups go later.</li></ul>` +
      form(ACCOUNT, [["delete", "1"]], DOWNLOAD + button("Delete my desk", "sure") + back),
  );
}

async function remove(env, person) {
  await closeDesk(env, person);
  return show("Your desk is being deleted", "<p>Claude can't open it any more, and it's erased within the hour. You can remove Desk from Claude's connector settings.</p>");
}

/** What someone sees when their account page, or something on it, fails. */
export const failed = (headers) => show("That didn't work", `<p>Something went wrong on our side. Your account page shows how things are now.</p><p><a class="ouro-button" href="${ACCOUNT}">Open your account page</a></p>`, { status: 503, headers });

/** What someone sees after signing in to add that way to `desk`, or to `keep` only that one. */
export async function changeWays(request, env, person, { desk, keep }, headers) {
  const here = await whoIsHere(request, env);
  if (!here) return signInFirst(headers);
  if (here.id !== desk) return go(ACCOUNT, headers);
  await count(env, here.ours, "signed_in");
  if (keep) {
    return (await keepOneWay(env, here, person))
      ? go(`${ACCOUNT}?one`, headers)
      : show("That doesn't open this desk", `<p>So there's nothing to keep, and nothing changed. Sign in with one you already use here.</p>${form(ACCOUNT, [], button("Try again", "one") + back)}`, { status: 409, headers });
  }
  const result = await addWay(env, here, person);
  if (result === "added") return go(`${ACCOUNT}?added`, headers);
  const again = (words) => `<p>${words}</p>${form(ACCOUNT, [], button("Try another", "add") + back)}`;
  return result === "same"
    ? show("You already sign in that way", again("Choose the other one: Apple if you use your email, or a different email address."), { headers })
    : show("That opens another desk", again("It already has a desk of its own, so it can't open this one too. Nothing changed on either desk."), { status: 409, headers });
}
