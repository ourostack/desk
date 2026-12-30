const g = globalThis.r4451; g.shown = g.shown || 0;
for (let i = 0; i < 20 && g.state === "running"; i++) await wait(10000);
await wait(5000); log(g.state, "made", g.me.made); for (const n of g.notes.slice(3)) log(n);
log("notices", flat((await w.locator(".notification-toast:visible").allInnerTexts()).join(" / ")).replace(/\?[^\s]*/g, "?…"));
await command("MCP: List Servers"); await wait(3000); log(JSON.stringify(await picks())); await w.keyboard.press("Escape");
