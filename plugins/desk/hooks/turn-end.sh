# Desk's turn-end command (hooks.json, copilot-hooks.json) sources this in the host's own shell, with `desk_host` (claude or copilot) and
# `desk_root` (the plugin folder) set. The agent waits for this hook, and on a busy machine starting Node alone can take longer than the
# host's limit, so the shell saves the host's input, starts the check in the background and answers. The check tells the agent nothing at
# the end of a turn: its note comes with the next prompt (lib/turn-end-note.cjs).
# Where that can't be done (lib/save-input.sh), the check runs in the foreground, within its own 1.5 s.
desk_run=turn-end-$$
desk_read=5
. "$desk_root/hooks/lib/save-input.sh"
if [ -z "$desk_in" ]; then exec node "$desk_root/hooks/turn-end.cjs" "$desk_host"; fi
# Its own process group, where the shell can give it one, so that nothing the host does to this hook's group reaches it.
if [ -n "$BASH_VERSION" ]; then set -m; fi
{ rm -f "$desk_in"; exec node "$desk_root/hooks/turn-end.cjs" "$desk_host" background; } < "$desk_in" > /dev/null 2>&1 &
exit 0
