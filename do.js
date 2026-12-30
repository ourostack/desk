globalThis.ask = async (words, most) => {
  const c = w.locator(".interactive-session:visible").first(), end = Date.now() + most; let last = "";
  await c.locator(".interactive-input-part .monaco-editor").first().click(); await w.keyboard.type(words); await w.keyboard.press("Enter"); await wait(8000);
  while (Date.now() < end) {
    const t = flat(await c.innerText().catch(() => ""));
    const yes = c.locator(".monaco-button:visible").filter({ hasText: /^\s*(Allow|Allow Once|Continue)\b/ }).first();
    if (await yes.count()) { log("asked:", t.slice(-700)); await shot("asked"); await yes.click(); await wait(4000); continue; }
    if (!(await c.locator(".codicon-stop-circle:visible").count())) { log("finished"); break; }
    const s = t.replace(/\d+m \d+s|\d+s/g, "").slice(-300); if (s.length !== last.length && !/^.*(Working|Reasoning|Analyzing|Evaluating|longer)/.test(s)) log("so far", t.slice(-300)); last = s;
    await wait(4000);
  }
  await wait(2500); await shot("answer"); log("chat", flat(await c.innerText()).slice(0, 1500));
};
await ask("Save this to my desk: The spare key is with Jo at number 12.", 540000);
