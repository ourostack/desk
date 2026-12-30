log("extensions", sh("ls /usr/share/code/resources/app/extensions | grep -i -E 'copilot|ollama' || true").trim());
log("ollama", sh("curl -s http://localhost:11434/api/tags | head -c 300"));
await w.getByText("Add Models").last().click(); await wait(5000); await picks("add models"); await around("add models"); await shot("add-models");
log("logs", sh("ls -R /tmp/trial/user/logs | head -80"));
log("exthost", sh("grep -rhi -E 'byok|copilot.*activat|ollama' /tmp/trial/user/logs | tail -25 || true"));
