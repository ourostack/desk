await w.locator(".tab").filter({ hasText: "Hello" }).first().click(); await wait(2000); log("hello said", flat((await w.locator(".interactive-response:visible").allInnerTexts()).join(" || ")));
await w.locator(".tab").filter({ hasText: /^Chat/ }).last().click(); await wait(1500);
await w.locator(".interactive-input-part .monaco-editor:visible").first().click(); await w.keyboard.type("Save this to my desk: The spare key is with Jo at number 12."); await w.keyboard.press("Enter");
for (let i = 0; i < 9; i++) { await wait(10000); if (i === 1) await shot("20s"); await around("t" + i); const t = flat((await w.locator(".interactive-session:visible").first().innerText())); if (i % 2 === 0) log("chat", t.slice(-500)); if (fs.existsSync(T + "url")) { log("sign-in address opened"); break; } }
log("links/buttons", JSON.stringify(await w.locator(".interactive-session:visible .monaco-button, .interactive-session:visible a").allInnerTexts()));
log("mcp", sh("grep -hi -E \"'desk'|authenticat\" /tmp/trial/user/logs/*/agenthost.log | tail -6 | cut -c1-300 || true"));
