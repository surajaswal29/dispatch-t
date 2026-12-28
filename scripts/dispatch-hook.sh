#!/bin/bash
# Claude Code hook for Dispatch: records the session state (working, needs_you, done, idle, end)
# for this pane. Prints nothing, because UserPromptSubmit output is added to Claude's context.
input=$(cat)
if [ -z "$DISPATCH_PANE" ] || [ -z "$DISPATCH_STATE_DIR" ]; then
  exit 0
fi
state=$1
file_base="$DISPATCH_STATE_DIR/$DISPATCH_PANE"

if [ "$state" = "end" ]; then
  rm -f "$file_base.state" "$file_base.status.json"
  exit 0
fi
# The idle reminder fires about a minute after Claude stops; the pane already shows done.
if [ "$state" = "needs_you" ] && printf '%s' "$input" | grep -q '"notification_type" *: *"idle_prompt"'; then
  exit 0
fi
# A permission prompt is recorded as the reason, so Dispatch can show Approve / Reject.
reason=""
if [ "$state" = "needs_you" ] && printf '%s' "$input" | grep -q '"notification_type" *: *"permission_prompt"'; then
  reason=" permission"
fi
mkdir -p "$DISPATCH_STATE_DIR"
printf '%s %s%s\n' "$state" "$(date +%s)" "$reason" > "$file_base.state"
