// A made-up person: a throwaway inbox, the sign-in on my.ouro.bot, and deleting the desk afterwards.
import { chromium } from "playwright";
import { publicEncrypt, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
const HERE = new URL(".", import.meta.url).pathname, API = "https://api.maildrop.cc/graphql";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hide = (s) => console.log("::add-mask::" + s);
const letters = (n) => [...randomBytes(n)].map((b) => "abcdefghijklmnopqrstuvwxyz"[b % 26]).join("");
async function drop(query, variables) {
  for (let i = 0; ; i++) {
    const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) }).then((x) => x.json()).catch(() => null);
    if (r?.data) return r.data;
    if (i > 8) throw new Error("the inbox service doesn't answer");
    await wait(4000);
  }
}
export async function person(log) {
  const m = "robin" + letters(14), address = m + "@maildrop.cc";
  hide(address); hide(m);
  const used = new Set();
  log("made-up person, sealed", publicEncrypt(readFileSync(HERE + "pub.pem"), Buffer.from(address)).toString("base64"));
  // Maildrop loses some mail and is late with some, so ask for another code every four minutes.
  const code = async (p) => {
    for (let i = 1; i <= 300; i++) {
      for (const { id } of (await drop("query($m:String!){inbox(mailbox:$m){id}}", { m })).inbox) {
        if (used.has(id)) continue;
        used.add(id);
        const { message: x } = await drop("query($m:String!,$id:String!){message(mailbox:$m,id:$id){headerfrom subject html data}}", { m, id });
        const c = (x.subject + " " + (x.html || x.data || "").replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")).match(/(?<![\w#=-])\d{6,8}(?![\w-])/);
        log("mail came", c ? "with a code" : "without a code");
        if (c) { hide(c[0]); return c[0]; }
      }
      if (i % 48 === 0) { const again = p.getByText(/resend|send (me )?(a )?(new|another) code|didn.t (get|receive)/i).last(); log("no code yet; asking again:", await again.innerText().catch(() => "no such link")); await again.click({ timeout: 5000 }).catch(() => {}); }
      await wait(5000);
    }
    throw new Error("no code came");
  };
  const b = await chromium.launch({ args: ["--no-sandbox"] });
  const together = await b.newContext({ viewport: { width: 390, height: 844 } });
  const open = async (fresh) => {
    const p = await (fresh ? await b.newContext({ viewport: { width: 390, height: 844 } }) : together).newPage();
    const says = async (l) => { await wait(3000); log(`[web ${l}]`, p.url().split("?")[0].split("#")[0], "::", (await p.locator("body").innerText().catch(() => "")).replaceAll(m, "(address)").replace(/\s*\n\s*/g, " | ").slice(0, 500)); };
    const microsoft = async (l) => {
      await p.waitForURL(/ciamlogin/, { timeout: 60000 }); await wait(3000);
      const i = p.locator("input[type=email]:visible,input[name=username]:visible,input[name=loginfmt]:visible").first();
      if (await i.count()) { await i.fill(address); await wait(500); await p.keyboard.press("Enter"); }
      for (let k = 0; k < 12 && !/Enter code/i.test(await p.locator("body").innerText()); k++) { await wait(2500); if (k === 3 || k === 7) await p.locator("#idSIButton9:visible,button:visible:has-text('Next'),input[type=submit]:visible").last().click().catch(() => {}); }
      await says(l + " code page");
      await p.locator("input:visible").first().fill(await code(p)); await p.keyboard.press("Enter"); await wait(6000);
      for (let k = 0; k < 4 && /ciamlogin/.test(p.url()); k++) { await says(l + " more"); await p.locator("input[type=submit]:visible,button[type=submit]:visible").first().click().catch(() => {}); await wait(4000); }
      await says(l + " in");
    };
    return { p, says, microsoft };
  };
  const me = {
    made: false,
    async signIn(url) {
      const { p, says, microsoft } = await open();
      await p.goto(url); await says("consent");
      await p.getByRole("button", { name: "Continue" }).click(); await microsoft("sign in");
      const make = p.getByRole("button", { name: /^(Make my desk|Connect)$/ });
      if (await make.count()) { me.made = true; await make.click(); await wait(5000); await says("made"); }
    },
    async account(del) {
      const { p, says, microsoft } = await open(true);
      await p.goto("https://my.ouro.bot/account"); await microsoft("account");
      if (!del) return;
      await p.getByRole("button", { name: "Delete my desk" }).click(); await microsoft("delete");
      await p.getByRole("button", { name: "Delete my desk" }).click(); await says("deleted");
    },
    close: () => b.close(),
  };
  return me;
}
