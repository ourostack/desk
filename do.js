await w.keyboard.press("Escape"); await wait(800); await w.keyboard.press("Escape"); await wait(800);
await w.locator(".tab").filter({ hasText: "spare key" }).first().click(); await wait(1500);
for (let i = 0; i < 40; i++) { if (!(await w.locator(".interactive-session:visible").first().locator(".codicon-stop-circle").count())) break; await wait(10000); }
await wait(2000); await shot("signed-out-answer"); log("chat", flat(await w.locator(".interactive-session:visible").first().innerText()).slice(-1500)); log("url?", fs.existsSync(T + "url"));
await around("after answer");
