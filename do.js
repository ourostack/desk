const f = T + "user/User/settings.json", s = JSON.parse(fs.readFileSync(f, "utf8")); s["window.dialogStyle"] = "custom"; fs.writeFileSync(f, JSON.stringify(s, null, 1)); await wait(2000);
await app.evaluate(({ shell }) => { globalThis.opened = []; shell.openExternal = async (u) => { globalThis.opened.push(u); }; });
await shot("begin"); log("page", flat(await w.locator(".monaco-workbench").innerText()).slice(0, 400));
await command("MCP: Add Server"); await wait(1500); await pick(/HTTP/); await wait(1500); await w.keyboard.type("https://my.ouro.bot/mcp"); await w.keyboard.press("Enter"); await wait(2500);
await w.keyboard.press("Control+A"); await w.keyboard.type("desk"); await w.keyboard.press("Enter"); await wait(2500); log("where", JSON.stringify(await picks())); await pick(/^\s*Global/); await wait(2500); log("which", JSON.stringify(await picks())); await pick(/Copilot Global/);
await wait(6000); await shot("added");
await command("MCP: List Servers"); await wait(3000); await shot("list-no-chat"); log("with no chat opened, List Servers says", JSON.stringify(await picks()));
if ((await picks()).some((x) => /^desk/.test(x))) { await pick("desk"); await wait(2500); log("desk says", JSON.stringify(await picks())); await shot("desk-no-chat"); }
await w.keyboard.press("Escape"); await wait(500); await w.keyboard.press("Escape");
await command("Chat: New Chat Editor"); await wait(8000);
const first = w.locator(".interactive-session:visible").first(), foot = async () => flat(await first.locator(".interactive-input-part").innerText()); log("footer", await foot());
if (!/granite4/.test(await foot())) { const add = w.getByText("Add Models", { exact: true }); if (await add.count()) { await add.first().click(); await wait(8000); await w.keyboard.press("Escape"); await wait(3000); } log("footer", await foot()); }
await shot("chat");
await command("MCP: List Servers"); await wait(3000); log("with a new chat open, List Servers says", JSON.stringify(await picks())); await w.keyboard.press("Escape");
