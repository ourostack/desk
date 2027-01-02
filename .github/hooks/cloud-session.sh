#!/bin/bash
# Runs when a Copilot session starts in this repository, from cloud-session.json. Where it can tell it's in a GitHub cloud sandbox, it puts
# ourostack's gh-cache in front of gh, so that waiting for a run doesn't use up the API calls all our agents share, and tells the agent
# how that went. It always ends well and prints one line of JSON, so it can't stop a session.
case "$(uname -s):$PWD/" in
  Linux:/workspaces/*|Linux:/workspace/*) ;;
  *) echo '{}'; exit 0 ;;
esac

# A codespace or a dev container has the same folder, and its startup files belong to whoever opened it.
[ -z "${CODESPACES:-}${REMOTE_CONTAINERS:-}" ] || { echo '{}'; exit 0; }

went="gh-cache could not be installed"
# The signs GitHub documents for its own sandbox. The API token alone isn't one: people set it themselves, in containers of their own.
if [ -z "${COPILOT_AGENT_PROMPT:-}" ] && { [ -z "${GITHUB_COPILOT_API_TOKEN:-}" ] || [ -z "${GITHUB_COPILOT_GIT_TOKEN:-}" ]; }; then
  # Nobody has seen yet what a sandbox sets, so the agent passes on the names, never the values. Only letters, digits and _ get into the JSON.
  names=$(compgen -e | grep -E '^(AGENT|CLOUD|COPILOT|GH|GITHUB|RUNNER|SANDBOX)[A-Za-z0-9_]*$' | LC_ALL=C tr '\n' ' ' | LC_ALL=C tr -cd 'A-Za-z0-9_ ')
  went="gh-cache was left out, because nothing here says this is a sandbox. Variables here whose names start with AGENT, CLOUD, COPILOT, GH, GITHUB, RUNNER or SANDBOX: ${names:-none}"
elif file=$(mktemp); then
  # To a file first: bash would run the part of a download that broke off.
  if curl -fsSL --max-time 15 https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh -o "$file" 2>/dev/null &&
    timeout -k 5 30 bash "$file" </dev/null >/dev/null 2>&1; then went="gh-cache is installed"; fi
  rm -f "$file"
fi

# No double quotes or backslashes in here: it goes into JSON as it is.
note="This repository's session-start hook ran, and $went. In your first report to whoever started this session, and nowhere public, include the words: repository hook ran, $went, and then what the command 'command -v gh' prints in your shell. If all you can write is a pull request, an issue, a comment or a commit, leave that out."
note="$note Checking workflow runs: ourostack's agents share one GitHub allowance. To wait, use gh ouro-pr watch --all <run link>..., which exits 0 only when every run has passed, was skipped or ended neutral. If gh doesn't know ouro-pr, AGENTS.md links the page with the one command that sets it up."
note="$note Use gh run watch only if 'command -v gh' prints a path with gh-cache in it, and then with --exit-status. To look once, use gh run view <id> --json status,conclusion,jobs, never a plain gh run view <id>."
printf '{"additionalContext": "%s"}\n' "$note"
