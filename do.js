await w.keyboard.press("Escape"); await w.keyboard.press("Escape");
await command("Chat: New Chat Editor"); await wait(4000);
log("box", flat((await w.locator(".interactive-session:visible").allInnerTexts()).join(" || ")));
await shot("new");
const box = w.locator(".interactive-input-part .monaco-editor:visible").first(); await box.click(); await w.keyboard.type("Say hello in three words."); await shot("typed"); await w.keyboard.press("Enter");
for (let i = 0; i < 24; i++) { await wait(10000); const t = flat((await w.locator(".interactive-response").allInnerTexts()).join(" || ")); if (i % 3 === 0) log("so far", t.slice(-200)); if (t && !/\d+s$|Working|Considering|Reasoning|longer than/.test(t)) { log("answered", t); break; } if (await w.locator(".monaco-dialog-box:visible").count()) { await around("dialog"); break; } }
log("sign-in opened", fs.existsSync(T + "url"));
log("ollama", sh("tail -8 /tmp/ollama.log | cut -c1-300"));
