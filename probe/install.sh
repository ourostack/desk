#!/bin/bash
# Installs one release of Desk and Superpowers with Claude Code's own installer, and prints what arrived.
set -eu -o pipefail
export HOME="$RUNNER_TEMP/home"
mkdir -p "$HOME"
cd "$RUNNER_TEMP"
if [ "$WHICH" = old ]; then
  git clone -q https://github.com/ourostack/desk marketplace
  git -C marketplace checkout -q "$COMMIT"
  node -e '
    const fs = require("fs"), file = "marketplace/.claude-plugin/marketplace.json", all = JSON.parse(fs.readFileSync(file));
    const { source } = all.plugins.find(p => p.name === "desk"); source.sha = process.env.COMMIT; delete source.ref;
    fs.writeFileSync(file, JSON.stringify(all));'
  claude plugin marketplace add "$PWD/marketplace"
else
  claude plugin marketplace add ourostack/desk
fi
claude plugin install desk@ourostack
claude plugin install superpowers@ourostack
claude plugin list
node -e '
  const fs = require("fs"), all = JSON.parse(fs.readFileSync(process.env.HOME + "/.claude/plugins/installed_plugins.json")).plugins;
  const at = (name) => all[name + "@ourostack"][0].installPath;
  console.log("VERSION", process.env.WHICH, JSON.parse(fs.readFileSync(at("desk") + "/plugin.json")).version);
  const live = fs.readFileSync(at("desk") + "/skills/live-ui-iteration/SKILL.md", "utf8");
  const check = fs.readFileSync(at("superpowers") + "/skills/brainstorming/builder-check-prompt.md", "utf8");
  console.log("being asked to show is the go:", live.includes("Being asked to show something is the go to show it"));
  console.log("walks through as everybody who meets it:", check.includes("Walk through it as the people or agents who meet it"));'
