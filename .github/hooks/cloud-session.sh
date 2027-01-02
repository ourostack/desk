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
# What a sandbox was seen to set on 2 January 2027; GitHub documents neither. Both, and set even if empty.
if [ -z "${COPILOT_AGENT_JOB_ID+set}" ] || [ -z "${GITHUB_ENVIRONMENT_ID+set}" ]; then
  went="gh-cache was left out, because nothing here says this is a sandbox"
elif file=$(mktemp); then
  # To a file first: bash would run the part of a download that broke off.
  if ! curl -fsSL --max-time 15 https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh -o "$file" 2>/dev/null; then
    went="$went, because its installer could not be downloaded"
  elif timeout -k 5 30 bash "$file" </dev/null >/dev/null 2>&1; then went="gh-cache is installed"
  else went="$went: its installer ended with $?"; fi
  rm -f "$file"
fi

# No double quotes or backslashes in here: it goes into JSON as it is.
note="This repository's session-start hook ran, and $went. In your first report to whoever started this session, and nowhere public, include the words: repository hook ran, $went, and then what the command 'command -v gh' prints in your shell. If all you can write is a pull request, an issue, a comment or a commit, leave that out."
note="$note Checking workflow runs: ourostack's agents share one GitHub allowance. To wait, use gh ouro-pr watch --all <run link>..., which exits 0 only when every run has passed, was skipped or ended neutral. If gh doesn't know ouro-pr, AGENTS.md links the page with the one command that sets it up."
note="$note Use gh run watch only if 'command -v gh' prints a path with gh-cache in it, and then with --exit-status. To look once, use gh run view <id> --json status,conclusion,jobs, never a plain gh run view <id>."
printf '{"additionalContext": "%s"}\n' "$note"
