# Desk's session-start command (hooks.json, copilot-hooks.json) sources this in the host's own shell when `node` is on PATH, with
# `desk_host` (claude or copilot) and `desk_root` (the plugin folder) set. On a busy machine Node can need longer than the host allows, and a
# host that stops the hook gives the agent nothing. So Node runs in the background and writes its answers to a file, one JSON line each: first
# the foundation on its own, then the whole startup context. The shell hands over the last one after `desk_wait` seconds, or as soon as
# Node ends, or a short line of its own when Node has not answered at all. Node carries on after that: it records the session and starts the boot.
# Node takes `<file>.taken` before it claims the boot's result (lib/staged-answer.cjs), and the shell takes it before it gives up, so the
# result is never claimed for an answer nobody reads.
# On Windows a background process holds the host's pipe open, so Node runs in the foreground there.
# A headless evaluator session gets no startup output (mcp/src/factory/headless-flag.cjs).
if [ -n "$DESK_FACTORY_HEADLESS" ] && [ "$DESK_FACTORY_HEADLESS" != 0 ]; then exit 0; fi
desk_wait=7
desk_hook=$desk_root/hooks/$desk_host-session-start.cjs
desk_runs=
if [ "$OS" != Windows_NT ] && [ -z "$MSYSTEM" ]; then
  case $XDG_STATE_HOME in /*) desk_runs=$XDG_STATE_HOME ;; *) if [ -n "$HOME" ]; then desk_runs=$HOME/.local/state; fi ;; esac
fi
if [ -z "$desk_runs" ]; then exec node "$desk_hook"; fi
desk_runs=$desk_runs/ouroboros-skills/desk/hook-runs
desk_out=$desk_runs/session-start-$$
desk_umask=$(umask)
umask 077
if ! { { [ -d "$desk_runs" ] || mkdir -p "$desk_runs"; } && rm -f "$desk_out.taken" && : > "$desk_out"; } 2>/dev/null; then umask "$desk_umask"; exec node "$desk_hook"; fi
if [ -t 0 ]; then : > "$desk_out.in"; else cat > "$desk_out.in"; fi
exec 4< "$desk_out"
{
  if [ -n "$BASH_VERSION" ]; then set -m; fi
  {
    rm -f "$desk_out.in"
    umask "$desk_umask"
    DESK_HOOK_ANSWER=$desk_out node "$desk_hook" >> "$desk_out" 2> /dev/null 4<&-
    rm -f "$desk_out"
    rm -f "$desk_out.taken"
    echo done
  } < "$desk_out.in" 2> /dev/null &
  { sleep "$desk_wait"; echo late; sleep 7; echo last; } < /dev/null 2> /dev/null 4<&- &
} | {
  read -r desk_end
  if [ "$desk_end" = late ]; then
    if (set -C; : > "$desk_out.taken") 2> /dev/null; then
      # Node ended meanwhile, and its clean-up came before this file.
      if [ ! -e "$desk_out" ]; then rm -f "$desk_out.taken"; fi
    else
      read -r desk_end
    fi
  fi
  desk_answer=
  while IFS= read -r desk_line; do desk_answer=$desk_line; done <&4
  if [ -n "$desk_answer" ]; then
    printf '%s\n' "$desk_answer"
  elif [ "$desk_end" != done ]; then
    case $desk_root in
      *[\"\\]*) desk_text='Load the desk:using-desk skill before anything else.' ;;
      *) desk_text="Read $desk_root/skills/using-desk/SKILL.md before anything else" ;;
    esac
    if [ "$desk_host" = copilot ]; then
      case $desk_root in *[\"\\]*) ;; *) desk_text="$desk_text, then, unless started with \`--agent\`, act as Desk's worker: read $desk_root/agents/worker.agent.md" ;; esac
    fi
    desk_text="${desk_text%.}. This machine is too busy for Desk's startup to finish in time, so it carries on in the background. Call desk_status for the boot's result before you say anything about the desk's state. A child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores this."
    if [ "$desk_host" = claude ]; then
      printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$desk_text"
    else
      printf '{"additionalContext":"%s"}\n' "$desk_text"
    fi
  fi
}
exit 0
