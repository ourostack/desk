# Desk's session-start command (hooks.json, copilot-hooks.json) sources this in the host's own shell when `node` is on PATH, with
# `desk_host` (claude or copilot) and `desk_root` (the plugin folder) set. On a busy machine Node can need longer than the host allows, and a
# host that stops the hook gives the agent nothing. So Node runs in the background and writes its answers to a file, one JSON line each: first
# the foundation on its own, then the whole startup context. The shell hands over the last one after `desk_wait` seconds, or as soon as
# Node ends, or a short text of its own when Node has not answered at all. Node carries on after that: it records the session and starts the boot.
# Node takes `<file>.taken` before it claims the boot's result (lib/staged-answer.cjs), and the shell takes it before it gives up, so the
# result is never claimed for an answer nobody reads.
# Where that can't be done (lib/save-input), Node runs in the foreground.
# The waits below, with the time to save the input, stay inside the host's 20 s.
# A headless evaluator session gets no startup output (mcp/src/factory/headless-flag.cjs).
if [ -n "$DESK_FACTORY_HEADLESS" ] && [ "$DESK_FACTORY_HEADLESS" != 0 ]; then exit 0; fi
desk_wait=10
desk_hook=$desk_root/hooks/$desk_host-session-start.cjs
desk_run=session-start-$$
desk_read=3
. "$desk_root/hooks/lib/save-input"
if [ -z "$desk_in" ]; then exec node "$desk_hook"; fi
desk_out=$desk_runs/$desk_run
if ! {
  { { [ ! -e "$desk_out" ] && [ ! -L "$desk_out" ] && [ ! -e "$desk_out.taken" ] && [ ! -L "$desk_out.taken" ]; } || rm -f "$desk_out" "$desk_out.taken"; } && true > "$desk_out"
} 2>/dev/null; then umask "$desk_umask"; exec node "$desk_hook" < "$desk_in"; fi
exec 4< "$desk_out"
{
  if [ -n "$BASH_VERSION" ]; then set -m; fi
  {
    rm -f "$desk_in"
    umask "$desk_umask"
    DESK_HOOK_ANSWER=$desk_out node "$desk_hook" >> "$desk_out" 2> /dev/null 4<&-
    rm -f "$desk_out"
    rm -f "$desk_out.taken"
    echo done
  } < "$desk_in" 2> /dev/null &
  if [ -z "$BASH_VERSION" ]; then
    { sleep "$desk_wait"; echo late; sleep 5; echo last; } < /dev/null 2> /dev/null 4<&- &
  fi
} | {
  if [ -n "$BASH_VERSION" ]; then
    read -r -t "$desk_wait" desk_end || desk_end=late
  else
    read -r desk_end
  fi
  if [ "$desk_end" = late ]; then
    if (set -C; : > "$desk_out.taken") 2> /dev/null; then
      # Node ended meanwhile, and its clean-up came before this file.
      if [ ! -e "$desk_out" ]; then rm -f "$desk_out.taken"; fi
    else
      if [ -n "$BASH_VERSION" ]; then
        read -r -t 5 desk_end || true
      else
        read -r desk_end
      fi
    fi
  fi
  desk_answer=
  while IFS= read -r desk_line; do desk_answer=$desk_line; done <&4
  if [ -n "$desk_answer" ]; then
    printf '%s\n' "$desk_answer"
  else
    case $desk_root in
      *[\"\\]*) desk_text='Load the desk:using-desk skill before anything else.' ;;
      *) desk_text="Read $desk_root/skills/using-desk/SKILL.md before anything else" ;;
    esac
    if [ "$desk_host" = copilot ]; then
      case $desk_root in *[\"\\]*) ;; *) desk_text="$desk_text, then, unless started with \`--agent\`, act as Desk's worker: read $desk_root/agents/worker.agent.md" ;; esac
    fi
    desk_text="${desk_text%.}. Desk's startup hadn't answered when this session started. Call desk_status for its result before you say anything about the desk's state. If you can't find desk_status, it's probably still starting, which can take over an hour on a busy computer: carry on without it and look again later. A child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores this."
    # The rule in lib/shared-computer.cjs, word for word, because only Node could read it from there; a test compares them.
    desk_text="$desk_text Stop your own work by task, shell or exact process ID. Without one, check its folder and start time; if unsure, leave it running and say so. Never stop by name or pattern (\`pkill\`, \`killall\`, \`taskkill /IM\`); on a Mac an option after \`pkill\`'s pattern counts as another pattern. Before drafting GitHub text, follow PSH-015 (\`pr-surface-hygiene\`): use a private file or finished stdin; compare full saved text and PR title."
    # Node may turn these off in Copilot's settings after this, and it only says so in the answer that wasn't ready.
    if [ "$desk_host" = copilot ]; then desk_text="$desk_text Unless the person's Copilot settings turn them on, add no AI co-author trailer to commits, save nothing to Copilot's own memory, and ask questions in plain chat, never with the ask_user form."; fi
    if [ "$desk_host" = claude ]; then
      printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$desk_text"
    else
      printf '{"additionalContext":"%s"}\n' "$desk_text"
    fi
  fi
}
exit 0
