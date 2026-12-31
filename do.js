const c = w.locator(".interactive-session:visible").first();
const say = async (t) => { await c.locator(".interactive-input-part .monaco-editor").first().click(); await w.keyboard.type(t); await w.keyboard.press("Enter"); await wait(8000); };
await say("Find the desk_save tool with tool_search_tool, then call desk_save to save this note: The spare key is with Jo at number 12.");
await follow(300000);
if (!/Saved\./.test(flat(await c.innerText()))) { await say("Now call desk_save to save this note: The spare key is with Jo at number 12."); await follow(240000); }
calls();
