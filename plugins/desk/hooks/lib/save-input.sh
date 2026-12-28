# Sourced by turn-end.sh and session-start.sh, which run Node in the background and so save the host's input for it first. They set
# `desk_run` (this run's file name) and `desk_read` (how many seconds the host gets to finish its input). This sets `desk_in` to the
# saved input, or to nothing when Node must run in the foreground: on Windows, where a background process holds the host's pipe open, or
# when Desk's state folder can't be written. `desk_umask` is the host's own umask, which this makes private.
# A regular built-in such as `true` makes an empty file here, because dash ends the script when a redirection on `:` fails.
desk_in=
desk_runs=
desk_umask=$(umask)
if [ "$OS" != Windows_NT ] && [ -z "$MSYSTEM" ]; then
  case $XDG_STATE_HOME in /*) desk_runs=$XDG_STATE_HOME ;; *) if [ -n "$HOME" ]; then desk_runs=$HOME/.local/state; fi ;; esac
fi
if [ -n "$desk_runs" ]; then
  desk_runs=$desk_runs/ouroboros-skills/desk/hook-runs
  umask 077
  if { { [ -d "$desk_runs" ] || mkdir -p "$desk_runs"; } && true > "$desk_runs/$desk_run.in"; } 2>/dev/null; then
    desk_in=$desk_runs/$desk_run.in
    if [ ! -t 0 ]; then
      exec 3<&0
      # Whichever ends first lets `read` go on, so a host that leaves its input open doesn't hold this up.
      {
        { cat <&3 > "$desk_in"; echo; } 2>/dev/null &
        { exec 3<&-; sleep "$desk_read"; echo; } < /dev/null 2>/dev/null &
      } | { read -r desk_line; }
      exec 3<&-
    fi
  else
    umask "$desk_umask"
  fi
fi
