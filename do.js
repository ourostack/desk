const S = (s) => flat(s).replace(/\?[^\s"')\]|]*/g, "?…").slice(0, 700);
const box = w.locator(".monaco-dialog-box:visible");
const says = async (l) => log(l, "dialog:", S((await box.allInnerTexts()).join(" / ")) || "none", "| notices:", S((await w.locator(".notification-toast:visible").allInnerTexts()).join(" / ")));
await command("Developer: Reload Window").catch((e) => log("reload", String(e).slice(0, 100))); await wait(20000); await w.locator(".monaco-workbench").waitFor({ timeout: 60000 }); await shot("reloaded");
await command("MCP: List Servers"); await wait(3000); log(JSON.stringify(await picks()));
await pick("desk"); await wait(2500); log(JSON.stringify(await picks()));
await pick("Authenticate"); await wait(5000);
for (let i = 0; i < 6; i++) { await says("step " + i); const go = box.locator(".monaco-button").filter({ hasText: /^(Allow|Open|Continue|Yes)$/ }).first(); if (await go.count()) { log("press", await go.innerText()); await go.click(); } await wait(3000); if ((await app.evaluate(() => globalThis.opened.length))) break; }
const o = await app.evaluate(() => globalThis.opened);
log("opened", o.length);
if (o.length) {
  const u = new URL(o[o.length - 1]);
  log(u.origin + u.pathname, "returns to", (u.searchParams.get("redirect_uri") || "").replace(/:\d+/, ":port"), "names", [...u.searchParams.keys()].join(","));
  const { person } = await import(process.cwd() + "/probe/person.mjs");
  const g = globalThis.r4451 = { notes: [], state: "running" };
  g.me = await person((...a) => g.notes.push(a.join(" ")));
  g.job = g.me.signIn(u.href).then(() => { g.state = "done"; }, (e) => { g.state = "failed " + String(e).split("\n")[0].replace(/\?\S*/g, "?…").slice(0, 200); });
  await wait(60000); log(g.state); for (const n of g.notes) log(n); await says("vs code now");
}
