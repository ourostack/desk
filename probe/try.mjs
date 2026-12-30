// Follows my.ouro.bot's own steps for VS Code. Never prints an address, a code or a sign-in URL's query.
import { _electron } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const SEEN = HERE + "seen/", T = "/tmp/trial/", STAGE = readFileSync(HERE + "stage", "utf8").trim(), MODEL = readFileSync(HERE + "model", "utf8").trim();
const DESK = "https://my.ouro.bot/mcp";
mkdirSync(SEEN, { recursive: true }); mkdirSync(T + "user/User", { recursive: true, mode: 0o700 }); mkdirSync(T + "folder", { recursive: true });
writeFileSync(T + "open.sh", `#!/bin/sh\numask 077\nprintf '%s' "$1" > ${T}url.tmp && mv ${T}url.tmp ${T}url\n`); chmodSync(T + "open.sh", 0o755);
writeFileSync(T + "user/User/settings.json", JSON.stringify({ "telemetry.telemetryLevel": "off", "update.mode": "none", "workbench.startupEditor": "none", "security.workspace.trust.enabled": false, "chat.byokUtilityModelDefault": "mainAgent", "chat.agentHost.byokModels.enabled": true }, null, 1));
writeFileSync(T + "user/User/chatLanguageModels.json", JSON.stringify([{ name: "Ollama", vendor: "ollama", url: "http://localhost:11434" }], null, 1));
const env = { ...process.env, BROWSER: T + "open.sh" };
const app = await _electron.launch({ executablePath: "/usr/share/code/code", args: ["--no-sandbox", "--password-store=basic", "--disable-gpu", "--user-data-dir=" + T + "user", "--extensions-dir=" + T + "ext", T + "folder"], env, timeout: 120000 });
const w = await app.firstWindow({ timeout: 120000 });
let n = 0;
const said = [];
const log = (...a) => { const t = [new Date().toISOString().slice(11, 19), ...a].join(" "); console.log(t); said.push(t); };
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
for (const t of [/Continue without Signing In/, /^(Get Started|Done|Finish|Start|Skip|Continue)/]) { const x = w.getByText(t).last(); if (await x.isVisible().catch(() => false)) { await x.click(); await wait(2500); await shot("welcome-closed"); } }
await part(".auxiliarybar", "chat panel");
// The chat box's own pickers: who runs the chat, and the model.
const chat = () => w.locator(".interactive-session:visible").first();
const POP = ".action-widget:visible, .context-view:visible, .monaco-menu:visible, .quick-input-widget:visible";
async function open(button, l) {
  await chat().locator(".interactive-input-part a, .interactive-input-part .action-label, .interactive-input-part .action-item, .chat-secondary-toolbar a").filter({ hasText: button }).last().click({ timeout: 10000 }); await wait(2500);
  log(`[${l}]`, flat((await w.locator(POP).allInnerTexts()).join(" || ")).slice(0, 900)); await shot(l);
}
async function choose(re) { await w.locator(POP).getByText(re).first().click({ timeout: 10000 }); await wait(2500); }
// Small steps from a side branch, answered on another, before anybody signs in: nothing private is on screen yet.
if (STAGE === "live") {
  const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1e8 });
  const OUT = "/tmp/out"; execFileSync("sh", ["-c", `mkdir -p ${OUT} && cd ${OUT} && git init -q -b seen && git config user.name probe && git config user.email probe@users.noreply.github.com && git remote add origin https://x-access-token:$GH_TOKEN@github.com/ourostack/desk.git`]);
  const Steps = Object.getPrototypeOf(async () => {}).constructor;
  let done = "", turn = 0;
  for (const end = Date.now() + 100 * 60000; Date.now() < end; await wait(3000)) {
    let code; try { git("fetch", "-q", "--depth", "1", "origin", "probe/vscode-4451-do"); code = git("show", "FETCH_HEAD:do.js"); } catch { continue; }
    if (code === done) continue;
    done = code; said.length = 0; const from = n; turn++;
    if (/^\/\/ stop/.test(code)) break;
    try { await new Steps("w", "app", "log", "wait", "shot", "command", "picks", "pick", "around", "part", "flat", "T", "fs", "sh", "quick", code)(w, app, log, wait, shot, command, picks, pick, around, part, flat, T, await import("node:fs"), (c) => execFileSync("sh", ["-c", c], { encoding: "utf8" }), quick); } catch (e) { log("STOPPED", flat(e.message).slice(0, 600)); }
    await around("end"); await shot("end-" + turn);
    execFileSync("sh", ["-c", `rm -f ${OUT}/*.png; ls ${SEEN} | tail -n +${from + 1} | while read f; do cp "${SEEN}$f" ${OUT}/; done`]);
    writeFileSync(OUT + "/log.txt", "turn " + turn + "\n" + said.join("\n") + "\n");
    execFileSync("sh", ["-c", `cd ${OUT} && git add -A && git commit -q -m "turn ${turn}" && git push -q -f origin HEAD:refs/heads/probe/vscode-4451-seen`], { stdio: "ignore" });
  }
  await Promise.race([app.close().catch(() => {}), wait(15000)]); process.exit(0);
}
await step("add the server", async () => {
  await command("MCP: Add Server"); await picks("kind"); await pick(/HTTP/); await picks("address");
  await w.keyboard.type(DESK); await w.keyboard.press("Enter"); await picks("name");
  await w.keyboard.press("Control+A"); await w.keyboard.type("desk"); await w.keyboard.press("Enter");
  if ((await picks("where")).length) { await pick(/Global|User/); if ((await picks("which-copilot")).length) await pick(/Copilot Global|Global/); }
  await wait(6000); await around("added"); await shot("added");
});
let runner = readFileSync(HERE + "runner", "utf8").trim();
async function setUp(l) {
  const model = new RegExp(MODEL.split(":")[0], "i");
  if (!(await chat().getByText(new RegExp("^\\s*" + runner + "\\s*$")).count())) { await open(/^\s*(Copilot|Local)\s*$/, l + "-runners"); await choose(new RegExp("^\\s*" + runner)); }
  await open(/Fusion|Auto|granite|qwen|Pick Model|Add Models?$/i, l + "-models");
  if (!(await w.locator(POP).getByText(model).count())) { await choose(/Ollama/); await shot(l + "-models-ollama"); }
  await choose(model); await w.keyboard.press("Escape");
  log("chat box says", flat(await chat().locator(".interactive-input-part").innerText()));
}
// One question in a chat of its own, saying yes to each tool as a person would.
async function ask(l, text, minutes) {
  await command("Chat: New Chat Editor"); await wait(3000);
  await setUp(l);
  const box = w.locator(".interactive-input-part .monaco-editor:visible").first(); await box.click(); await w.keyboard.type(text); await wait(1000); await shot(l + "-typed"); await w.keyboard.press("Enter");
  let last = "", still = 0;
  for (let i = 0; i < minutes * 6; i++) {
    await wait(10000);
    await around(l);
    const yes = chat().locator(".monaco-button:visible", { hasText: /^(Allow|Continue|Run)/ }).first();
    if (await yes.count()) { await part(".interactive-session:visible", l + " asks", 1200); await shot(l + "-asks"); await yes.click().catch(() => {}); still = 0; continue; }
    const t = (await w.locator(".interactive-response").allInnerTexts()).join(" || "), busy = await w.locator(".interactive-response.chat-response-loading").count();
    if (i % 6 === 0) log("so far", busy ? "(working)" : "(finished)", flat(t).slice(-250));
    still = !busy && t && t === last ? still + 1 : 0; last = t;
    if (still >= 2) break;
  }
  await part(".interactive-session:visible", l + " answered"); await shot(l + "-answered"); await around(l);
  return last;
}
if (STAGE === "look") for (runner of ["Copilot", "Local"]) await step(runner + " answers", async () => { await ask("hello-" + runner, "Say hello in three words.", 9); log("sign-in address opened by itself:", existsSync(T + "url")); });
await step("sign-in opens", async () => {
  await command("MCP: List Servers"); await w.keyboard.press("Escape");
  if (!existsSync(T + "url")) { await w.locator(".tab").filter({ hasText: "mcp-config.json" }).first().click(); await wait(2000); await w.locator(".codelens-decoration a").filter({ hasText: "Start" }).first().click({ timeout: 10000 }); await wait(3000); await around("start pressed"); await shot("start-pressed"); }
  for (let i = 0; i < 12 && !existsSync(T + "url"); i++) {
    const b = w.locator(".monaco-dialog-box:visible .monaco-button", { hasText: /^(Allow|Open|Trust|Continue|Yes)/ }).first();
    if (await b.count()) { await around("ask" + i); await shot("ask" + i); await b.click(); }
    await wait(3000);
  }
  log("sign-in address opened:", existsSync(T + "url") ? readFileSync(T + "url", "utf8").split("?")[0] : "none");
  if (existsSync(T + "url")) { const q = new URL(readFileSync(T + "url", "utf8")).searchParams; log("client", q.get("client_id")?.replace(/[A-Za-z0-9_-]{16,}/g, "…"), "back to", q.get("redirect_uri")); }
  await shot("after-ask");
});

if (STAGE === "full") {
  const who = await (await import("./person.mjs")).person(log);
  let made = false;
  await step("sign in", async () => { await who.signIn(readFileSync(T + "url", "utf8")); made = true; await wait(8000); await around("signed in"); await shot("signed-in"); await command("MCP: List Servers"); });
  if (made) {
    await step("save", async () => { const t = await ask("save", "Save this to my desk: The spare key is with Jo at number 12.", 25); if (!/desk_save/.test(t)) throw new Error("no desk_save in the chat"); });
    await step("find", async () => { const t = await ask("find", "Look on my desk: who has the spare key?", 25); if (!/desk_search/.test(t) || !/Jo/.test(t)) throw new Error("not found through the desk"); });
  }
  if (who.made) await step("delete the desk", () => who.account(true));
  await who.close();
}
for (const f of ["user/User/mcp.json", "user/User/settings.json"]) if (existsSync(T + f)) log(f, readFileSync(T + f, "utf8").replace(/\s+/g, " ").slice(0, 600));
await Promise.race([app.close().catch(() => {}), wait(15000)]);
process.exit(failed);
