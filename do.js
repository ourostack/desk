await command("MCP: List Servers"); await wait(2500); await pick("desk"); await wait(2500);
await pick("Authenticate"); await wait(4000); await shot("after-authenticate"); await around("authenticate");
const b = w.locator(".monaco-dialog-box .monaco-button:visible"); log("dialog", flat(await w.locator(".monaco-dialog-box").innerText().catch(() => "none")), JSON.stringify(await b.allInnerTexts().catch(() => [])));
for (let i = 0; i < 3 && !fs.existsSync(T + "url"); i++) { const go = w.locator(".monaco-dialog-box .monaco-button:visible").filter({ hasText: /^(Allow|Open|Continue|Yes)$/ }).first(); if (await go.count()) { log("press", await go.innerText()); await go.click(); } await wait(4000); }
await shot("before-browser"); 
if (!fs.existsSync(T + "url")) { log("no address opened"); await around("no address"); }
else {
  const u = new URL(fs.readFileSync(T + "url", "utf8").trim().split("\n").pop());
  log("opened", u.origin + u.pathname, "returns to", (u.searchParams.get("redirect_uri") || "").replace(/:\d+/, ":port"), "names", [...u.searchParams.keys()].join(","));
  const { person } = await import(process.cwd() + "/probe/person.mjs");
  const g = globalThis.r4451 = { notes: [], state: "running" };
  g.me = await person((...a) => g.notes.push(a.join(" ")));
  g.job = g.me.signIn(u.href).then(() => { g.state = "done"; }, (e) => { g.state = "failed " + String(e).split("\n")[0].replace(/\?\S*/g, "?…").slice(0, 200); });
  await wait(75000); log(g.state); for (const n of g.notes) log(n);
}
