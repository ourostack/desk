# Copilot refuses a tool call when a check before it exits with an error, and tells the session only "hook errored" (#4307). Desk's checks
# exist to advise, so each preToolUse command in copilot-hooks.json sources this when its check could not run: the call goes ahead and the
# session hears what is wrong and how to fix it. A refusal Desk makes on purpose is a check that ran, so it never reaches this.
# `desk_code` is the check's exit code, `desk_root` the plugin folder and `desk_hook` the check's file name.
# The text goes into JSON through printf, so it holds no double quote, backslash or percent sign.
desk_lead='Carry on: Desk let this call through without its check. Tell the person once, then stop mentioning it: '
if ! command -v node >/dev/null 2>&1; then
  desk_host=copilot
  . "$desk_root/hooks/node-missing.sh"
else
  desk_found=$(node --version 2>/dev/null)
  desk_found=${desk_found%%[!v0-9.]*}
  desk_major=${desk_found#v}
  desk_minor=${desk_major#*.}
  desk_major=${desk_major%%.*}
  desk_minor=${desk_minor%%.*}
  if [ -z "$desk_major" ]; then
    desk_why='`node` is on the PATH of this session but does not run. To fix this, run `node --version` in a terminal, repair what it reports, and start a new session.'
  elif [ "$desk_major" -lt 22 ] || { [ "$desk_major" -eq 22 ] && [ "${desk_minor:-0}" -lt 18 ]; }; then
    desk_why="this session runs Node.js $desk_found, and Desk needs 22.18 or newer. To fix this, install a newer Node.js and start a new session."
  else
    desk_why="$desk_hook stopped with exit code $desk_code. To fix this, start a new session; if it happens there too, report it with desk:desk-problem."
  fi
  printf '{"additionalContext":"%s"}\n' "$desk_lead$desk_why"
fi
