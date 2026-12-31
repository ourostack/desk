globalThis.say = async (t) => { const c = w.locator(".interactive-session:visible").first(); await c.locator(".interactive-input-part .monaco-editor").first().click(); await w.keyboard.type(t); await w.keyboard.press("Enter"); await wait(8000); };
log("ollama", sh("ollama ps; free -g | head -2; tail -n 400 /tmp/trial/ollama.log 2>/dev/null | grep -i -E 'trunc|context|n_ctx|POST' | tail -6 | cut -c1-240 || true"));
await command("Chat: New Chat Editor"); await wait(8000);
log("new chat", flat(await w.locator(".interactive-session:visible").first().innerText()).slice(0, 300));
await say("Find the desk_save tool with tool_search_tool, then call desk_save to save this note: The spare key is with Jo at number 12.");
await follow(530000); calls();
