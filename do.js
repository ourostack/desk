log("windows", sh("for i in $(xdotool search --onlyvisible --name '.' 2>/dev/null); do echo \"$i $(xdotool getwindowname $i) $(xdotool getwindowgeometry $i | tail -1)\"; done | cut -c1-160 || true"));
log("setting", fs.readFileSync(T + "user/User/settings.json", "utf8").includes("dialogStyle"));
const f = sh("ls /tmp/trial/user/logs/*/window1/exthost/httpsmy*.log").trim();
log("auth log", fs.readFileSync(f, "utf8").replace(/\?[^\s"')]*/g, "?…").split("\n").slice(-25).map((l) => l.slice(0, 260)).join("\n"));
log("toasts", JSON.stringify(await w.locator(".notification-toast").allInnerTexts()));
await command("MCP: List Servers"); await wait(2500); log(JSON.stringify(await picks())); await w.keyboard.press("Escape");
