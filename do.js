const g = globalThis.r4451;
const hide = (s) => s.replace(/robin[a-z]+(@maildrop\.cc)?/g, "(address)").replace(/\?[^\s"')]*/g, "?…");
const found = sh("grep -l desk_search -r /home/runner/.copilot/session-state --include=events.jsonl 2>/dev/null || true").trim().split("\n").filter(Boolean); log("files", found.length);
for (const f of found) for (const l of fs.readFileSync(f, "utf8").split("\n")) { if (!l) continue; const e = JSON.parse(l); if (/tool\.execution_(start|complete)|error/.test(e.type) || e.type === "assistant.message") log(e.timestamp, e.type, hide(JSON.stringify(e.data)).slice(0, 1300)); }
log("desk log", hide(sh("grep -h -i -E 'desk' /tmp/trial/user/logs/*/window1/agentHostMcpServer*.log /tmp/trial/user/logs/*/agenthost.log | grep -i -E 'error|fail|warn' | tail -8 | cut -c1-400 || true")));
log(g.state); for (const n of g.notes.slice(g.shown)) log(n);
