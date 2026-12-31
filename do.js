await follow(420000);
const said = flat(await w.locator(".interactive-session:visible").first().innerText());
log("tools started", sh("grep -h -i 'Tool started' /tmp/trial/user/logs/*/agenthost.log | tail -3 | cut -c1-200"));
const g = globalThis.r4451;
if (/desk_search/.test(sh("grep -h -i 'Tool started' /tmp/trial/user/logs/*/agenthost.log | tail -2"))) { g.shown = g.notes.length; g.state = "deleting"; g.me.account(true).then(() => { g.state = "deleted"; }, (e) => { g.state = "failed " + String(e).split("\n")[0].replace(/\?\S*/g, "?…").slice(0, 200); }); log("delete started"); }
