// The pages for sharing: who is in a space, inviting someone, and accepting. A person does these here, so that nothing written in a note can.
import { addToClaude, ALWAYS_ALLOW, button, escapeHtml, form, go, ONE_CONNECTOR, show } from "./html.js";
import { byPerson, toSignIn, whoIsHere } from "./signin.js";
import { callMe, invite, invitedTo, join, spacesOf, takeOut, uninvite, waiting } from "./spaces.js";

const signInAgain = (address, label) => form(address, [], button(label, "again", true));
const nothing = (address) => show("Nothing here", `<p>There's no shared space at this address, or you aren't in it.</p>${address ? `<p>You may be in it with the other way you sign in, Apple or your email.</p>${signInAgain(address, "Sign in the other way")}` : ""}`, { status: 404 });
const used = (address) => show("This link doesn't work any more", `<p>An invitation works once, for a week, and someone can cancel it. Ask them for a new link.</p>${address ? `<p>If you're the one who used it, sign in to open what's shared.</p>${signInAgain(address, "Sign in")}` : ""}`, { status: 410 });
const AGAIN = `<p class="ouro-lede">You're signed in again. Nothing has changed yet, so press what you wanted once more.</p>`;
const back = (handle, label) => `<a class="ouro-button ouro-button-secondary" href="/spaces/${handle}">${label}</a>`;
const nameField = (name) => `<p><label for="name">Your name, as the people here will see it</label></p><p><input class="ouro-field ouro-focus-ring" id="name" name="name" value="${escapeHtml(name ?? "")}" maxlength="40" autocomplete="name" required></p>`;

export async function people(request, env) {
  const { pathname, origin, searchParams } = new URL(request.url);
  const [, place, key, ...rest] = pathname.split("/");
  if (rest.length) return nothing();
  const post = request.method === "POST";
  // A form on someone else's site can't press our buttons.
  if (post && request.headers.get("origin") !== origin) return nothing();
  const fields = post ? await request.formData() : null;
  // These pages can have been left open on a computer other people use, so changing who is in a space needs a sign-in from the last few minutes.
  const account = await whoIsHere(request, env, fields ? 600 : undefined);
  return place === "join" ? joining(env, account, key, fields, searchParams.has("signed")) : space(env, account, key, fields, searchParams, byPerson(request));
}

async function joining(env, account, invitation, fields, signed) {
  const invited = await invitedTo(env, invitation);
  if (!invited) return used();
  const address = `/join/${invitation}`;
  if (fields?.has("again")) return toSignIn(env, null, undefined, address, { prompt: "login" });
  if (account && (await spacesOf(env, account)).some(({ id }) => id === invited.id)) return go(`/spaces/${invited.handle}${fields ? "?joined" : ""}`);
  if (invited.used) return used(address);
  // Opening the link does nothing by itself, because messaging apps open it to show a preview.
  if (!account && !fields) return show(`${invited.from ?? "Someone"} is sharing ${invited.title} with you`, `<p>It's a set of notes you can both read and add to, by asking Claude.</p><p>You'll need Claude, and a free account works. Sign in here with Apple or your email, and you'll get a private desk of your own too.</p>${form(address, [], button("Continue"))}`);
  // They were on the last page, so they have an account.
  if (!account) return fields.has("name") ? toSignIn(env, null, undefined, `${address}?signed`, { prompt: "login" }) : toSignIn(env, null, undefined, address);
  const name = String(fields?.get("name") ?? "");
  if (name && (await callMe(env, account, name))) {
    if (await join(env, account, invitation)) return go(`/spaces/${invited.handle}?joined`);
    // Someone used it meanwhile: this person, when they pressed twice.
    return (await spacesOf(env, account)).some(({ id }) => id === invited.id) ? go(`/spaces/${invited.handle}?joined`) : used(address);
  }
  return show(`Join ${invited.title}`, `${signed ? AGAIN : ""}<p>Everyone in it can read what's there and change it. The rest of your desk stays private.</p>${form(address, [], button("Join"), nameField(account.name))}`);
}

async function space(env, account, handle, fields, arrived, person) {
  const address = `/spaces/${handle}`;
  if (!account || fields?.has("again")) return toSignIn(env, null, undefined, fields && !fields.has("again") ? `${address}?signed` : address, { prompt: account || fields ? "login" : "create", person });
  const here = (await spacesOf(env, account)).find((one) => one.handle === handle);
  if (!here) return nothing(address);
  const keeper = here.keeper === account.id;
  if (fields?.has("invite") && keeper) {
    if (!account.name && !(await callMe(env, account, String(fields.get("name") ?? "")))) return go(address);
    const made = await invite(env, account, here);
    return made ? invitation(env, here, `${env.PUBLIC_URL}/join/${made}`) : go(address);
  }
  if (fields?.has("uninvite") && keeper) {
    await uninvite(env, here);
    return go(address);
  }
  const out = here.people.find((one) => one.account === fields?.get("out") && (one.you || keeper));
  if (out && !fields.has("sure")) return askFirst(here, out);
  if (out) {
    const erase = fields.has("erase");
    const gone = await takeOut(env, here, out.account, erase);
    if (!out.you) return go(address);
    if (gone) return erase ? show(`${here.title} is being erased`, "<p>It's gone in a few minutes. Your own desk hasn't changed.</p>") : show(`You've left ${here.title}`, "<p>Your own desk hasn't changed.</p>");
    // Someone joined or left while they were deciding, so now it's another question.
    const now = (await spacesOf(env, account)).find(({ id }) => id === here.id);
    return now ? askFirst(now, now.people.find(({ you }) => you)) : nothing();
  }
  return whoIsIn(env, account, here, { address, keeper, joined: arrived.has("joined"), signed: arrived.has("signed") });
}

async function whoIsIn(env, account, here, { address, keeper, joined, signed }) {
  const alone = here.people.length === 1;
  const unused = keeper ? await waiting(env, here) : 0;
  const row = ({ account: id, name, you, keeper: kept }) =>
    `<li class="ouro-list-row"><span class="ouro-list-words"><span>${escapeHtml(you ? (account.name ? `${account.name} (you)` : "You") : name)}</span>${kept && !alone ? "<span>Can invite and remove people</span>" : ""}</span>${you || keeper ? form(address, [["out", id]], button(you ? (alone ? "Erase" : "Leave") : `Remove ${name}`, "", true)) : ""}</li>`;
  return show(
    here.title,
    (signed ? AGAIN : "") +
      (joined ? `<p class="ouro-lede">You're in. Add Desk to Claude, then ask it “What's in ${escapeHtml(here.title)}?”</p>${addToClaude(env, true)}<p>${ALWAYS_ALLOW}</p><p>${ONE_CONNECTOR}</p>` : "") +
      `<h2>${alone ? "Only you are in it" : "Who's in it"}</h2><ul class="ouro-list">${here.people.map(row).join("")}</ul>` +
      (keeper
        ? `<h2>Invite someone</h2><p>Share only with people you trust. Everyone here can read and change these notes, and what they write is read by your Claude too.</p>` +
          form(address, [["invite", "1"]], button("Make a link"), account.name ? "" : nameField(""))
        : "") +
      (unused ? `<h2>${unused === 1 ? "One link hasn't" : `${unused} links haven't`} been used yet</h2>${form(address, [], button(unused === 1 ? "Cancel it" : "Cancel them", "uninvite", true))}` : ""),
  );
}

function invitation(env, here, link) {
  const words = `I'm sharing my ${here.title} notes with you. Open this to read them and add to them with Claude: ${link}`;
  return show(
    "Send them this link",
    `<p>It lets one person into ${escapeHtml(here.title)}, and works for a week. Send it from here, or copy it into any app.</p>` +
      `<p><label class="ouro-sr-only" for="link">The link</label><input class="ouro-field ouro-focus-ring" id="link" value="${escapeHtml(link)}" readonly></p>` +
      `<div class="ouro-button-row"><a class="ouro-button" href="sms:?&amp;body=${encodeURIComponent(words)}">Send in a text</a><a class="ouro-button ouro-button-secondary" href="mailto:?subject=${encodeURIComponent(here.title)}&amp;body=${encodeURIComponent(words)}">Send in an email</a>${back(here.handle, "Done")}</div>`,
  );
}

function askFirst({ handle, title, people: them }, { account, name, you, keeper }) {
  const last = them.length === 1;
  const next = them.find((one) => !one.you)?.name;
  const what = !you
    ? "They won't see it from now on. Anything they already copied stays with them. Links nobody has used yet stop working too."
    : last
      ? "Nobody else is in it, so its notes are erased. That can't be undone. Notes on your own desk stay."
      : `You won't see it from now on, and you'd need a new link to come back. The notes stay with the others.${keeper ? ` ${escapeHtml(next)} will look after them. To stop sharing instead, go back and remove the others.` : ""}`;
  return show(you ? `${last ? "Erase" : "Leave"} ${title}?` : `Remove ${name}?`, `<p>${what}</p>${form(`/spaces/${handle}`, [["out", account], ["sure", "1"], ...(last ? [["erase", "1"]] : [])], button(you ? (last ? "Erase" : "Leave") : "Remove") + back(handle, "Go back"))}`);
}
