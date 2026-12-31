globalThis.follow = async (most) => {
  const c = w.locator(".interactive-session:visible").first(), end = Date.now() + most; let n = 0;
  while (Date.now() < end) {
    const yes = c.locator(".monaco-button:visible").filter({ hasText: /^\s*(Allow|Allow Once|Continue)\b/ }).first();
    if (await yes.count()) { log("asked:", flat(await c.innerText()).slice(-900)); if (n++ < 6) await shot("asked"); await yes.click(); await wait(4000); continue; }
    if (!(await c.locator(".codicon-stop-circle:visible").count())) { log("finished"); break; }
    await wait(3000);
  }
  await wait(2500); await shot("answer"); log("chat", flat(await c.innerText()).slice(0, 1800));
};
globalThis.calls = (tool) => { const hide = (s) => s.replace(/robin[a-z]+(@maildrop\.cc)?/g, "(address)").replace(/\?[^\s"')]*/g, "?…");
  for (const f of sh("ls -t /home/runner/.copilot/session-state/*/events.jsonl 2>/dev/null || true").trim().split("\n").filter(Boolean).slice(0, 4)) for (const l of fs.readFileSync(f, "utf8").split("\n")) { if (!l) continue; const e = JSON.parse(l); if (/tool\.execution_(start|complete)/.test(e.type)) log("event", f.split("/").at(-2).slice(0, 8), e.timestamp, e.type, hide(JSON.stringify(e.data)).slice(0, 700)); } };
const c = w.locator(".interactive-session:visible").first();
await c.locator(".interactive-input-part .monaco-editor").first().click(); await w.keyboard.type("Find the desk_save tool with tool_search_tool, then call desk_save to save this note: The spare key is with Jo at number 12."); await w.keyboard.press("Enter"); await wait(8000);
await follow(540000); calls();
