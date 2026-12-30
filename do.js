const names = await w.locator(".interactive-input-part:visible .action-label").evaluateAll(a => a.map(e => (e.getAttribute("aria-label") || e.title || "") + " / " + e.className.slice(0, 80)));
log("icons", JSON.stringify(names));
log("chat", flat(await w.locator(".interactive-session:visible").first().innerText()).slice(-400));
await w.locator(".interactive-input-part:visible .codicon-extensions, .interactive-input-part:visible [aria-label*='ool']").first().click({ timeout: 5000 }).catch(e => log("no tools icon", String(e).slice(0, 200)));
await wait(4000); await shot("tools-icon"); log("picks", JSON.stringify(await picks().catch(() => [])));
await w.keyboard.press("Escape"); await wait(1000);
await command("MCP: List Servers"); await wait(3000); await shot("list-servers"); log("servers", JSON.stringify(await picks().catch(() => [])));
await pick("desk").catch(e => log("no desk", String(e).slice(0, 200))); await wait(3000); await shot("desk-choices"); log("choices", JSON.stringify(await picks().catch(() => [])));
log("url?", fs.existsSync(T + "url"));
