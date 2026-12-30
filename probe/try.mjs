// Follows my.ouro.bot's own steps for VS Code. Never prints an address, a code or a sign-in URL's query.
import { _electron } from "playwright";
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const SEEN = HERE + "seen/", T = "/tmp/trial/", STAGE = readFileSync(HERE + "stage", "utf8").trim(), MODEL = readFileSync(HERE + "model", "utf8").trim();
const DESK = "https://my.ouro.bot/mcp";
mkdirSync(SEEN, { recursive: true }); mkdirSync(T + "user/User", { recursive: true, mode: 0o700 }); mkdirSync(T + "folder", { recursive: true });
writeFileSync(T + "open.sh", `#!/bin/sh\numask 077\nprintf '%s' "$1" > ${T}url.tmp && mv ${T}url.tmp ${T}url\n`); chmodSync(T + "open.sh", 0o755);
writeFileSync(T + "user/User/settings.json", JSON.stringify({ "telemetry.telemetryLevel": "off", "update.mode": "none", "workbench.startupEditor": "none", "security.workspace.trust.enabled": false, "chat.byokUtilityModelDefault": "mainAgent" }, null, 1));
writeFileSync(T + "user/User/chatLanguageModels.json", JSON.stringify([{ name: "Local", vendor: "customendpoint", apiKey: "none", apiType: "chat-completions", models: [{ id: MODEL, name: "Local model", url: "http://127.0.0.1:11434/v1/chat/completions", toolCalling: true, vision: false, maxInputTokens: 34000, maxOutputTokens: 5000 }] }], null, 1));
const env = { ...process.env, BROWSER: T + "open.sh" };
const app = await _electron.launch({ executablePath: "/usr/share/code/code", args: ["--no-sandbox", "--password-store=basic", "--disable-gpu", "--user-data-dir=" + T + "user", "--extensions-dir=" + T + "ext", T + "folder"], env, timeout: 120000 });
const w = await app.firstWindow({ timeout: 120000 });
let n = 0;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const flat = (s) => s.replace(/(https?:\/\/[^\s?]+)\?\S+/g, "$1?…").replace(/\s*\n\s*/g, " | ");
const shot = async (l) => { await w.screenshot({ path: `${SEEN}${String(++n).padStart(2, "0")}-${l}.png` }).catch((e) => log("no shot", e.message.slice(0, 80))); };
const quick = () => w.locator(".quick-input-widget:visible");
async function picks(l) {
  await wait(1500);
  const q = quick();
  if (!(await q.count())) { log(`[${l}] no quick input`); await shot(l); return []; }
  const rows = await q.locator(".monaco-list-row").evaluateAll((r) => r.map((x) => x.getAttribute("aria-label")));
  log(`[${l}]`, JSON.stringify({ placeholder: await q.locator("input").last().getAttribute("placeholder").catch(() => ""), says: flat(await q.innerText()).slice(0, 300), rows: rows.slice(0, 14) }));
  await shot(l);
  return rows;
}
async function command(c) {
  await w.keyboard.press("Escape"); await w.keyboard.press("F1"); await quick().waitFor({ timeout: 20000 });
  await w.keyboard.type(c, { delay: 15 }); await picks("command-" + c.replace(/\W+/g, "-")); await w.keyboard.press("Enter"); await wait(2000);
}
const pick = (re) => quick().locator(".monaco-list-row").filter({ hasText: re }).first().click({ timeout: 15000 });
async function around(l) {
  for (const sel of [".monaco-dialog-box:visible", ".notification-toast:visible"]) for (const t of await w.locator(sel).allInnerTexts()) log(`[${l}] ${sel.split(":")[0]}`, flat(t).slice(0, 500));
}
async function part(sel, l, max = 2500) { log(`[${l}]`, flat((await w.locator(sel).allInnerTexts()).join(" || ")).slice(0, max)); }
let failed = 0;
const step = async (l, f) => { try { log("== " + l); await f(); } catch (e) { failed = 1; log("STOPPED at", l, flat(e.message).slice(0, 400)); await around(l); await shot("stopped-" + l.replace(/\W+/g, "-")); } };

await w.locator(".monaco-workbench").waitFor({ timeout: 120000 }); await wait(12000); await shot("start"); await around("start");
await part(".auxiliarybar", "chat panel");
await step("add the server", async () => {
  await command("MCP: Add Server"); await picks("kind"); await pick(/HTTP/); await picks("address");
  await w.keyboard.type(DESK); await w.keyboard.press("Enter"); await picks("name");
  await w.keyboard.press("Control+A"); await w.keyboard.type("desk"); await w.keyboard.press("Enter");
  if ((await picks("where")).length) { await pick(/Global|User/); if ((await picks("which-copilot")).length) await pick(/Copilot Global|Global/); }
  await wait(6000); await around("added"); await shot("added");
});
await step("sign-in opens", async () => {
  for (let i = 0; i < 12 && !existsSync(T + "url"); i++) {
    const b = w.locator(".monaco-dialog-box:visible .monaco-button", { hasText: /^(Allow|Open|Trust|Continue|Yes)/ }).first();
    if (await b.count()) { await around("ask" + i); await shot("ask" + i); await b.click(); }
    await wait(3000);
  }
  log("sign-in address opened:", existsSync(T + "url") ? readFileSync(T + "url", "utf8").split("?")[0] : "none");
  if (existsSync(T + "url")) { const q = new URL(readFileSync(T + "url", "utf8")).searchParams; log("client", q.get("client_id")?.replace(/[A-Za-z0-9_-]{16,}/g, "…"), "back to", q.get("redirect_uri")); }
  await shot("after-ask");
});
await step("chat answers", async () => {
  await command("Chat: New Chat"); await part(".auxiliarybar", "new chat"); await shot("new-chat");
  const box = w.locator(".interactive-input-part .monaco-editor:visible").first(); await box.click(); await w.keyboard.type("Say hello in three words."); await wait(1000); await shot("typed"); await w.keyboard.press("Enter");
  for (let i = 0; i < 40; i++) { await wait(15000); const t = await w.locator(".interactive-response").allInnerTexts(); if (i % 4 === 0) log("so far", flat(t.join(" || ")).slice(-300)); if (await w.locator(".interactive-response:not(.chat-response-loading)").count()) break; }
  await part(".auxiliarybar", "answered"); await shot("answered"); await around("answered");
});
for (const f of ["user/User/mcp.json", "user/User/settings.json"]) if (existsSync(T + f)) log(f, readFileSync(T + f, "utf8").replace(/\s+/g, " ").slice(0, 600));
await app.close().catch(() => {});
process.exit(failed);
