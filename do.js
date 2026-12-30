sh("nohup ollama pull qwen3:4b >/tmp/trial/pull.log 2>&1 &");
log("logs", sh("grep -h -i 'tool_search' /tmp/trial/user/logs/*/agenthost.log | head -3 | cut -c1-600"));
const c = w.locator(".interactive-session:visible").first();
await c.locator(".interactive-input-part .monaco-editor").first().click(); await w.keyboard.type("That isn't what I asked. Find the desk_save tool with tool_search_tool, then call desk_save to save this note: The spare key is with Jo at number 12."); await w.keyboard.press("Enter"); await wait(8000);
await follow(420000);
log("tools started", sh("grep -h -i 'Tool started' /tmp/trial/user/logs/*/agenthost.log | tail -5 | cut -c1-200"));
log("pull", sh("tail -c 200 /tmp/trial/pull.log; ollama list; free -g | head -2; nproc"));
