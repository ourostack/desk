const S = (s) => flat(s).replace(/\?[^\s"')\]|]*/g, "?…").slice(0, 700);
sh("xdotool key --window 6291463 Escape; sleep 1; xdotool windowfocus 6291463 key Escape || true"); await wait(3000);
log("system dialog left", sh("xdotool search --onlyvisible --name '^Visual Studio Code$' || true"));
const box = w.locator(".monaco-dialog-box:visible"), says = async (l) => log(l, "dialog:", S(await box.innerText().catch(() => "none")), "| notices:", S((await w.locator(".notification-toast:visible").allInnerTexts()).join(" / ")));
await says("after dismissing");
for (let i = 0; i < 3 && await box.count(); i++) { await box.locator(".monaco-button").filter({ hasText: /^(Cancel|No)$/ }).first().click().catch(() => {}); await wait(2000); }
await w.locator(".notification-toast .monaco-button:visible").filter({ hasText: "Cancel" }).first().click({ timeout: 2000 }).catch(() => {}); await wait(2000); await says("cleared");
await command("MCP: List Servers"); await wait(2500); await pick("desk"); await wait(2500); await pick("Authenticate"); await wait(5000);
for (let i = 0; i < 5; i++) { await says("step " + i); const go = box.locator(".monaco-button").filter({ hasText: /^(Allow|Open|Continue|Yes)$/ }).first(); if (await go.count()) { log("press", await go.innerText()); await go.click(); } await wait(3000); if ((await app.evaluate(() => globalThis.opened.length))) break; }
const o = await app.evaluate(() => globalThis.opened);
log("opened", o.length);
if (o.length) {
  const u = new URL(o[o.length - 1]);
  log(u.origin + u.pathname, "returns to", (u.searchParams.get("redirect_uri") || "").replace(/:\d+/, ":port"), "names", [...u.searchParams.keys()].join(","));
  const { person } = await import(process.cwd() + "/probe/person.mjs");
  const g = globalThis.r4451 = { notes: [], state: "running" };
  g.me = await person((...a) => g.notes.push(a.join(" ")));
  g.job = g.me.signIn(u.href).then(() => { g.state = "done"; }, (e) => { g.state = "failed " + String(e).split("\n")[0].replace(/\?\S*/g, "?…").slice(0, 200); });
  await wait(75000); log(g.state); for (const n of g.notes) log(n); await says("vs code now");
}
