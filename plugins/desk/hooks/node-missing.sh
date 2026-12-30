# Desk's session-start command (hooks.json, copilot-hooks.json) sources this in the host's own shell when no `node` is on PATH, so
# neither Desk's hooks nor its tool servers can start. It runs shell builtins only (the one exception: on Windows, a single `reg query` for each
# registry PATH, when nothing was found by the folders below), installs nothing, and prints the session's context, leading with what to do:
# the install command for this platform and that a new session is needed because tool servers load only when a session starts, then the
# Node.js Desk needs (the engines floor in mcp/package.json). `desk_host` (claude or
# copilot) picks the host's output shape. The text goes into JSON through printf, so it holds no double quote, backslash or percent sign.
# A version manager the bootstrap would use comes first. nvm-windows also needs `nvm use`, because the host needs a `node` on PATH.
# On Windows, a node.exe that exists but is not on PATH (the app that started the session predates its install) gets the "installed at" message instead of install advice.
desk_where=
if [ "$OS" = Windows_NT ] || [ -n "$MSYSTEM" ]; then
  # Git Bash keeps Windows paths with backslashes, which the glob and the JSON text cannot use, so they become forward slashes first.
  desk_node=
  desk_where=', in the Windows registry PATH or in the usual install folders'
  desk_pf=${ProgramFiles:-$PROGRAMFILES}
  desk_pf=${desk_pf//\\//}
  desk_nvm=${NVM_SYMLINK//\\//}
  desk_local=${LOCALAPPDATA//\\//}
  desk_cr=$(printf '\r')
  for desk_candidate in "$desk_pf/nodejs/node.exe" "/c/Program Files/nodejs/node.exe" "$desk_nvm/node.exe"; do
    if [ -z "$desk_node" ] && [ -f "$desk_candidate" ]; then desk_node=$desk_candidate; fi
  done
  # fnm keeps one folder per installed version; the last match in glob order wins.
  desk_fnm=
  for desk_candidate in "$desk_local"/fnm/node-versions/*/installation/node.exe; do
    if [ -f "$desk_candidate" ]; then desk_fnm=$desk_candidate; fi
  done
  if [ -z "$desk_node" ]; then desk_node=$desk_fnm; fi
  # The registry's current PATH (machine, then user), which a session started before the Node install does not have in its environment.
  # MSYS_NO_PATHCONV keeps Git Bash from rewriting reg's /v switch as a path. Only the variables Windows itself defines are expanded.
  if [ -z "$desk_node" ] && command -v reg >/dev/null 2>&1; then
    for desk_key in 'HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' 'HKCU\Environment'; do
      desk_line=
      desk_out=$(MSYS_NO_PATHCONV=1 reg query "$desk_key" /v Path 2>/dev/null)
      while IFS= read -r desk_row; do
        case $desk_row in *REG_SZ*|*REG_EXPAND_SZ*) desk_line=$desk_row ;; esac
      done <<EOF
$desk_out
EOF
      desk_line=${desk_line//$desk_cr/}
      desk_line=${desk_line#*REG_EXPAND_SZ}
      desk_line=${desk_line#*REG_SZ}
      desk_line=${desk_line#"${desk_line%%[! ]*}"}
      desk_line=${desk_line//%SystemRoot%/${SystemRoot//\\//}}
      desk_line=${desk_line//%USERPROFILE%/${USERPROFILE//\\//}}
      desk_line=${desk_line//%LOCALAPPDATA%/$desk_local}
      desk_line=${desk_line//\\//}
      desk_rest=$desk_line\;
      while [ -z "$desk_node" ] && [ -n "$desk_rest" ]; do
        desk_dir=${desk_rest%%;*}
        desk_rest=${desk_rest#*;}
        desk_dir=${desk_dir# }
        if [ -n "$desk_dir" ] && [ -f "$desk_dir/node.exe" ]; then desk_node=$desk_dir/node.exe; fi
      done
    done
  fi
  if [ -n "$desk_node" ]; then
    desk_install=
  elif [ -n "$NVM_HOME" ]; then
    desk_install='run `nvm install lts` and then `nvm use lts` in a terminal'
  else
    desk_install='run `winget install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements` in a terminal'
  fi
elif [ -s "$NVM_DIR/nvm.sh" ] || [ -s "$HOME/.nvm/nvm.sh" ]; then
  desk_install='run `nvm install --lts` in a terminal'
elif [ -d /System/Library/CoreServices ]; then
  desk_install='run `brew install node` in a terminal (without Homebrew, use the installer from https://nodejs.org/en/download)'
else
  desk_install='install the nodejs package with the distribution package manager (for example `sudo apt install nodejs` or `sudo dnf install nodejs`) and check that `node --version` prints v22.18 or newer; if it is older, install the current LTS from https://nodejs.org/en/download'
fi
desk_text='To fix this, '"$desk_install"'. Then the person must open a new terminal and start a new session, because tool servers load only when a session starts. Desk needs Node.js 22.18 or newer, and this machine has no Node.js (no `node` on PATH'"$desk_where"'), so the Desk tool servers (desk, desk-web) cannot run and Desk tools do not work in this session.'
if [ -n "$desk_node" ]; then
  desk_text="To fix this, restart the app or background service that started this session, or open a new terminal and start the session from there; there is nothing to install. Desk needs Node.js 22.18 or newer. It is installed at $desk_node, but it is not on this session's PATH, because the app or service that started this session was started before Node was installed (or with an older PATH), so the Desk tool servers (desk, desk-web) cannot run and Desk tools do not work in this session."
fi
# The rule in lib/shared-computer.cjs, word for word, because only Node could read it from there; a test compares them.
desk_text="$desk_text Other agents may be working on this computer. To stop something you started, use its task ID, shell ID or exact process ID. Without one, check a process's folder and start time first, and if you can't tell whose it is, leave it running and say so. Ending processes by name or pattern (\`pkill\`, \`killall\`, \`taskkill /IM\`) stops theirs too, and on a Mac an option after \`pkill\`'s pattern counts as another pattern."
# Before a tool call (pre-tool-failed.sh) the session needs less: it has already heard the rest, and this repeats on every checked call.
if [ -n "$desk_lead" ]; then
  desk_text="${desk_lead}there is no \`node\` on this session's PATH. To fix this, ${desk_install:-restart the app that started this session}, then start a new session."
fi
if [ "$desk_host" = claude ]; then
  printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$desk_text"
else
  printf '{"additionalContext":"%s"}\n' "$desk_text"
fi
