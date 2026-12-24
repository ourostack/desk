// The pages for sharing: who is in a space, inviting someone, and accepting. A person does these here, so that nothing written in a note can.
import { addToClaude, button, escapeHtml, form, go, show } from "./html.js";
import { toSignIn, whoIsHere } from "./signin.js";
import { callMe, invite, invitedTo, join, spacesOf, takeOut, uninvite, waiting } from "./spaces.js";

const nothing = () => show("Nothing here", `<p>There's no shared space at this address, or you aren't in it any more.</p>`, { status: 404 });
const used = () => show("This link doesn't work any more", "<p>An invitation works once, for a week, and someone can cancel it. Ask them for a new link.</p>", { status: 410 });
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
  const account = await whoIsHere(request, env);
  return place === "join" ? joining(env, account, key, fields) : space(env, account, key, fields, searchParams.has("joined"));
}

async function joining(env, account, invitation, fields) {
  const invited = await invitedTo(env, invitation);
  if (!invited) return used();
  const address = `/join/${invitation}`;
  // Opening the link does nothing by itself, because messaging apps open it to show a preview.
  if (!account && !fields) return show(`${invited.from ?? "Someone"} is sharing ${invited.title} with you`, `<p>It's a set of notes you can both read and add to, by asking Claude.</p><p>Sign in with Apple or your email. That also makes a private desk of your own.</p>${form(address, [], button("Continue"))}`);
  if (!account) return toSignIn(env, null, undefined, address);
  if ((await spacesOf(env, account)).some(({ id }) => id === invited.id)) return go(`/spaces/${invited.handle}`);
  const name = String(fields?.get("name") ?? "");
  if (name && (await callMe(env, account, name))) return (await join(env, account, invitation)) ? go(`/spaces/${invited.handle}?joined`) : used();
  return show(`Join ${invited.title}`, `<p>Everyone in it can read what's there and change it. The rest of your desk stays private.</p>${form(address, [], button("Join"), nameField(account.name))}`);
}

async function space(env, account, handle, fields, joined) {
  const address = `/spaces/${handle}`;
  if (!account) return toSignIn(env, null, undefined, address);
  const here = (await spacesOf(env, account)).find((one) => one.handle === handle);
  if (!here) return nothing();
  const keeper = here.keeper === account.id;
  if (fields?.has("invite") && keeper) {
    if (!account.name && !(await callMe(env, account, String(fields.get("name") ?? "")))) return go(address);
    return invitation(env, here, `${env.PUBLIC_URL}/join/${await invite(env, account, here)}`);
  }
  if (fields?.has("uninvite") && keeper) {
    await uninvite(env, here);
    return go(address);
  }
  const out = here.people.find((one) => one.account === fields?.get("out") && (one.you || keeper));
  if (out && !fields.has("sure")) return askFirst(here, out);
  if (out) {
    await takeOut(env, here, out.account);
    return out.you ? show(`You've left ${here.title}`, "<p>Your own desk hasn't changed.</p>") : go(address);
  }
  return whoIsIn(env, account, here, { address, keeper, joined });
}

async function whoIsIn(env, account, here, { address, keeper, joined }) {
  const alone = here.people.length === 1;
  const unused = keeper ? await waiting(env, here) : 0;
  const row = ({ account: id, name, you, keeper: kept }) =>
    `<li class="ouro-list-row"><span class="ouro-list-words"><span>${escapeHtml(you ? (account.name ? `${account.name} (you)` : "You") : name)}</span>${kept && !alone ? "<span>Looks after this space</span>" : ""}</span>${you || keeper ? form(address, [["out", id]], button(you ? "Leave" : `Remove ${name}`, "", true)) : ""}</li>`;
  return show(
    here.title,
    (joined ? `<p class="ouro-lede">You're in. Ask Claude “What's in ${escapeHtml(here.title)}?”</p><h2>Not using Desk in Claude yet?</h2>${addToClaude(env)}` : "") +
      `<h2>${alone ? "Only you are in it" : "Who's in it"}</h2><ul class="ouro-list">${here.people.map(row).join("")}</ul>` +
      (keeper
        ? `<h2>Invite someone</h2><p>Share only with people you trust. Everyone here can read and change these notes, and what they write is read by your Claude too.</p>` +
          form(address, [["invite", "1"]], button("Make a link"), account.name ? "" : nameField(""))
        : "") +
      (unused ? `<h2>${unused === 1 ? "One link hasn't" : `${unused} links haven't`} been used yet</h2>${form(address, [], button(unused === 1 ? "Cancel it" : "Cancel them", "uninvite", true))}` : ""),
  );
}

function invitation(env, here, link) {
  const words = `Let's keep ${here.title} together: ${link}`;
  return show(
    "Send them this link",
    `<p>It lets one person into ${escapeHtml(here.title)}, and works for a week.</p>` +
      `<p><label class="ouro-sr-only" for="link">The link</label><input class="ouro-field ouro-focus-ring" id="link" value="${escapeHtml(link)}" readonly></p>` +
      `<div class="ouro-button-row"><a class="ouro-button" href="sms:?&amp;body=${encodeURIComponent(words)}">Send in a text</a><a class="ouro-button ouro-button-secondary" href="mailto:?subject=${encodeURIComponent(here.title)}&amp;body=${encodeURIComponent(words)}">Send in an email</a>${back(here.handle, "Done")}</div>`,
  );
}

function askFirst({ handle, title, people: them }, { account, name, you }) {
  const last = them.length === 1;
  const what = !you
    ? "They won't see it from now on. Anything they already copied stays with them. Links nobody has used yet stop working too."
    : last
      ? "Nobody else is in it, so its notes are erased. That can't be undone. Notes on your own desk stay."
      : "You won't see it from now on, and you'd need a new link to come back. The notes stay with the others.";
  return show(you ? `Leave ${title}?` : `Remove ${name}?`, `<p>${what}</p>${form(`/spaces/${handle}`, [["out", account], ["sure", "1"]], button(you ? (last ? "Leave and erase" : "Leave") : "Remove") + back(handle, "Go back"))}`);
}
