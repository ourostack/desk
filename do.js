sh("which xdotool || (sudo apt-get install -y -q xdotool >/dev/null 2>&1)");
log("windows", sh("for i in $(xdotool search --onlyvisible --name '.*' 2>/dev/null); do echo \"$i $(xdotool getwindowname $i) $(xdotool getwindowgeometry $i | tail -1)\"; done | cut -c1-160 || true"));
const f = T + "user/User/settings.json", s = JSON.parse(fs.readFileSync(f, "utf8")); s["window.dialogStyle"] = "custom"; fs.writeFileSync(f, JSON.stringify(s, null, 1)); await wait(3000);
log("nets", await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((x) => x.getTitle()).join(" ; ")));
log("providers", sh("cat $(ls -t /tmp/trial/user/logs/*/window1/exthost/exthost.log | head -1) | tail -15 | cut -c1-300"));
log("more", sh("ls -t /tmp/trial/user/logs/*/window1/*.log /tmp/trial/user/logs/*/window1/*/*.log /tmp/trial/user/logs/*/*.log | head -14; grep -rli 'my.ouro.bot' /tmp/trial/user/logs"));
