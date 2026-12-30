for (let i = 0; i < 40; i++) { const t = flat((await w.locator(".interactive-response").allInnerTexts()).join(" || ")); if (t && !/Working|Considering|Reasoning|Evaluating|longer than/.test(t)) { log("answered", t); break; } await wait(8000); }
await shot("hello");
await command("MCP: Add Server"); await pick(/HTTP/); await wait(1500);
await w.keyboard.type("https://my.ouro.bot/mcp"); await w.keyboard.press("Enter"); await wait(1500);
await w.keyboard.press("Control+A"); await w.keyboard.type("desk"); await w.keyboard.press("Enter"); await wait(1500);
await pick(/^Global/); await wait(1500); await pick(/Copilot Global/); await wait(15000); await around("added"); await shot("added");
log("opened by itself after adding", fs.existsSync(T + "url"));
await command("Chat: New Chat Editor"); await wait(20000); await around("new chat"); await shot("new-chat");
log("new chat", flat((await w.locator(".interactive-session:visible").first().innerText())));
log("opened by itself in a new chat", fs.existsSync(T + "url"));
log("mcp logs", sh("grep -rhi -E 'mcp|auth' /tmp/trial/user/logs/*/agenthost.log /tmp/trial/user/logs/*/window1/agentHostMcp* | tail -15 | cut -c1-400 || true"));
