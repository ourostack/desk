# Desk's turn-end command (hooks.json, copilot-hooks.json) sources this in the host's own shell, with `desk_host` (claude or copilot) and
# `desk_root` (the plugin folder) set. The agent waits for this hook, and on a busy machine starting Node alone can take longer than the
# host's limit, so the shell saves the host's input, starts the check in the background and answers. The check tells the agent nothing at
# the end of a turn: its note comes with the next prompt (lib/turn-end-note.cjs).
# On Windows a background process holds the host's pipe open, so the check runs in the foreground there, within its own 1.5 s.
desk_runs=
if [ "$OS" != Windows_NT ] && [ -z "$MSYSTEM" ]; then
  case $XDG_STATE_HOME in /*) desk_runs=$XDG_STATE_HOME ;; *) if [ -n "$HOME" ]; then desk_runs=$HOME/.local/state; fi ;; esac
fi
if [ -n "$desk_runs" ]; then
  desk_runs=$desk_runs/ouroboros-skills/desk/hook-runs
  desk_in=$desk_runs/turn-end-$$
  umask 077
  if { [ -d "$desk_runs" ] || mkdir -p "$desk_runs"; } 2>/dev/null && { cat > "$desk_in"; } 2>/dev/null; then
    # Its own process group, where the shell can give it one, so that nothing the host does to this hook's group reaches it.
    if [ -n "$BASH_VERSION" ]; then set -m; fi
    { rm -f "$desk_in"; exec node "$desk_root/hooks/turn-end.cjs" "$desk_host" background; } < "$desk_in" > /dev/null 2>&1 &
    exit 0
  fi
fi
exec node "$desk_root/hooks/turn-end.cjs" "$desk_host"
