globalThis.follow = async (most) => {
  const c = w.locator(".interactive-session:visible").first(), end = Date.now() + most; let n = 0;
  while (Date.now() < end) {
    const yes = c.locator(".monaco-button:visible").filter({ hasText: /^\s*(Allow|Allow Once|Continue)\b/ }).first();
    if (await yes.count()) { log("asked:", flat(await c.innerText()).slice(-900)); if (n++ < 6) await shot("asked"); await yes.click(); await wait(4000); continue; }
    if (!(await c.locator(".codicon-stop-circle:visible").count())) { log("finished"); break; }
    await wait(3000);
  }
  await wait(2500); await shot("answer"); log("chat", flat(await c.innerText()).slice(0, 1800));
};
await follow(480000);
log("mcp", sh("cat /tmp/trial/user/logs/*/agenthost.log | grep -i -E 'desk_|tool_search|toolCall|tool.execution' | tail -8 | cut -c1-260 || true"));
