// The privacy notice and the terms. They make lasting promises and name kinds of data, so an ordinary new feature needs no edit; the rule for both is https://github.com/ourostack/.github/blob/main/agents/privacy-and-terms.md. Change what is kept, who gets it or how long, and the words here change with it.
import { ACCOUNT, show } from "./html.js";

const FROM = "December 29, 2026";
const WRITE = `<a href="mailto:slugger@ouro.bot">slugger@ouro.bot</a>`;
const YOURS = `<a href="${ACCOUNT}">your account page</a>`;
const list = (...items) => `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;

export const privacy = () =>
  show(
    "Privacy at Desk",
    `<p class="ouro-lede">Your desk is yours. We don't read it, sell it, show you ads or train AI on it.</p>` +
      `<p>For Desk at my.ouro.bot, run by Ari Mendelow. In effect from ${FROM}.</p>` +
      `<h2>Who can open it</h2><p>You, the apps you connect and the people you share with. We could too, because we run the computers it's on. We won't open it or hand it over unless you ask us to or the law makes us. Please don't keep passwords there.</p>` +
      `<p>An app you connect, such as Claude, can read and change all of your desk. What its maker does with your notes is up to their own privacy policy.</p>` +
      `<p>A note you change or forget stays in your desk's history until you delete the desk.</p>` +
      `<h2>When you share</h2><p>Everyone in a shared space can read and change what's in it, and so can their apps. They see the name you chose. If you leave or delete your desk, what you wrote stays there with your name on it.</p>` +
      `<p>A private link works differently. With no sign-in, it opens part of a desk that someone else keeps on GitHub. Whoever can open that there can read all of it, and anyone with your link can read your part. To copy or delete it, ask the person who gave you the link.</p>` +
      `<h2>What we keep, and why</h2><p>Only what it takes to run Desk, fix it, protect it and answer you. Running it is our contract with you, <a href="/terms">the terms</a>. The rest is what the law calls our legitimate interest.</p>` +
      list(
        "<strong>Signing in:</strong> your email address, or a private one from the company you sign in with, such as Apple. You can't have a desk without one. For about a week, also when you signed in, from which network address and roughly where. And whether you use it for anything else of ours.",
        "<strong>Your desk:</strong> your notes and their history, the apps you connect, who you share with, where it's kept, how big it is, and the days you made it and last used it.",
        "<strong>Stopping abuse:</strong> your network address as a scrambled code, for about a day.",
        "<strong>Totals:</strong> how often things happen each day, such as saves and errors. They don't say who.",
        "<strong>Mail you send us:</strong> on our own computers too, until you ask us to delete it.",
      ) +
      `<p>Our pages use cookies only for signing in, and nobody follows you to other sites.</p>` +
      `<h2>Who helps us</h2><p>Each company gets only what its job needs, often outside your country and mostly in the US.</p>` +
      list(
        "<strong>Cloudflare</strong> runs Desk, and keeps your notes and the mail you send us.",
        "<strong>Microsoft</strong> runs the sign-in and emails your codes. If you sign in through another company, such as Apple, it knows you use Desk.",
        "<strong>GitHub</strong> keeps your desk if you move it there. We still hold a copy, so that your apps can search it. GitHub also runs the AI that reads your mail to us first. A person can read it too.",
      ) +
      `<h2>Taking it with you, or deleting it</h2><p>You can do both on ${YOURS}. We keep your desk until you delete it, or we close it as the terms explain.</p>` +
      `<p>Deleting it erases your notes within the hour, and any shared space only you are in. Your sign-in goes a few days later, unless you use it for something else of ours or we can't tell whether you do. A sign-in that never made a desk goes a few days after you last use it, unless the same is true. Cloudflare and Microsoft can still restore what's gone for about a month, and Cloudflare gives no date for clearing its last copies. A repository on your own GitHub is yours to delete.</p>` +
      `<p>To see, correct, delete, limit or object to anything we have about you, write to ${WRITE}. You can also complain to your privacy regulator.</p>` +
      `<h2>Children and changes</h2><p>Desk isn't for children under 13, and we delete any desk we learn is theirs.</p>` +
      `<p>Before we break a promise here, collect a new kind of information about you, use it for something new or share it with a new company you didn't choose, we'll tell you in Desk or by email. Other edits only change the date at the top.</p>`,
  );

export const terms = () =>
  show(
    "Terms for Desk",
    `<p class="ouro-lede">Your notes are yours. Use Desk fairly, and keep your own copy of anything you can't afford to lose.</p>` +
      `<p>Between you and Ari Mendelow, who runs Desk at my.ouro.bot. In effect from ${FROM}. By making a desk, you agree to these terms.</p>` +
      `<h2>Your notes</h2><p>We keep, copy and show them only to run Desk for you and the people you share with. <a href="/privacy">Privacy at Desk</a> says how.</p>` +
      `<h2>Fair use</h2><p>Don't use Desk to break the law, hurt anyone, get into someone else's desk or overload it. We can close a desk that does. Unless that would put someone at risk or the law forbids it, we'll tell you first and give you time to take a copy.</p>` +
      `<p>You need to be at least 13. If you're too young where you live to agree to this yourself, you also need a parent's yes.</p>` +
      `<h2>What we promise, and what we can't</h2><p>We do our best to keep Desk working and your notes safe, but we provide it as it is. It can be down, and an assistant can get a note wrong, so check what matters. You can download a copy any time on ${YOURS}.</p>` +
      `<p>We aren't responsible for what you lose by relying on Desk, except where the law says we are. Nothing here takes away rights the law gives you.</p>` +
      `<h2>Money and endings</h2><p>Desk costs you nothing unless you've said yes to a price first. You can delete your desk whenever you like. If we decide to close Desk, we'll tell you first and give you time to take your notes with you.</p>` +
      `<h2>Changes</h2><p>Before a change that takes something away from you, we'll tell you in Desk or by email. Questions go to ${WRITE}.</p>`,
  );
