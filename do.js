await command("Chat: New Chat Editor"); await wait(6000);
const c = w.locator(".interactive-session:visible").first(); log("new chat", flat(await c.innerText()).slice(0, 200));
await c.locator(".interactive-input-part .monaco-editor").first().click(); await w.keyboard.type("Find the desk_search tool with tool_search_tool, then call desk_search to look on my desk: who has the spare key?"); await w.keyboard.press("Enter"); await wait(8000);
await follow(500000);
log("tools started", sh("grep -h -i 'Tool started' /tmp/trial/user/logs/*/agenthost.log | tail -4 | cut -c1-200"));
