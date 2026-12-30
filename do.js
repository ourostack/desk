const S = (s) => s.replace(/\?[^\s"')\]]*/g, "?…");
log("auth log", S(sh("grep -rhi -E 'authenticat|openExternal|redirect|xdg|browser' /tmp/trial/user/logs --include=*.log | tail -25 | cut -c1-260 || true")));
log("browser", S(sh("env | grep -E '^(BROWSER|XDG|DISPLAY|DESKTOP)' ; ls -la /tmp/trial | head -20; which xdg-open")));
await app.evaluate(({ shell }) => { globalThis.opened = []; const was = shell.openExternal; globalThis.wasOpen = was; shell.openExternal = async (u) => { globalThis.opened.push(u); }; });
await w.locator(".notification-toast .monaco-button:visible").filter({ hasText: "Cancel" }).first().click().catch(() => {}); await wait(3000);
await shot("cancelled"); await around("cancelled");
await command("MCP: List Servers"); await wait(2500); log("servers", JSON.stringify(await picks())); await pick("desk"); await wait(2500); log("choices", JSON.stringify(await picks()));
await pick("Authenticate"); await wait(12000); await shot("again"); await around("again");
const o = await app.evaluate(() => globalThis.opened); log("opened", o.length, o.map((x) => { const u = new URL(x); return u.origin + u.pathname + " returns to " + (u.searchParams.get("redirect_uri") || "").replace(/:\d+/, ":port"); }).join(" ; "));
