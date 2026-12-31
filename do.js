const c = w.locator(".interactive-session:visible").first();
await c.locator(".interactive-input-part .monaco-editor").first().click(); await w.keyboard.type("Call desk_search now with the query: spare key. Then tell me who has the spare key."); await w.keyboard.press("Enter"); await wait(8000);
await follow(540000);
log("tools started", sh("grep -h -i 'Tool started' /tmp/trial/user/logs/*/agenthost.log | tail -3 | cut -c1-200"));
const g = globalThis.r4451;
if (/desk_search/.test(sh("grep -h -i 'Tool started' /tmp/trial/user/logs/*/agenthost.log | tail -2"))) { g.shown = g.notes.length; g.state = "deleting"; g.me.account(true).then(() => { g.state = "deleted"; }, (e) => { g.state = "failed " + String(e).split("\n")[0].replace(/\?\S*/g, "?…").slice(0, 200); }); log("delete started"); }
