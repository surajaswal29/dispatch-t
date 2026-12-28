#!/bin/bash
# Claude Code hook for Dispatch: records the session state (working, needs_you, done, idle, end,
# or permission for a PermissionRequest) for this pane. Prints nothing, because UserPromptSubmit
# output is added to Claude's context and PermissionRequest output would answer the prompt.
input=$(cat)
if [ -z "$DISPATCH_PANE" ] || [ -z "$DISPATCH_STATE_DIR" ]; then
  exit 0
fi
state=$1
file_base="$DISPATCH_STATE_DIR/$DISPATCH_PANE"

if [ "$state" = "end" ]; then
  rm -f "$file_base.state" "$file_base.status.json" "$file_base.permission.json"
  exit 0
fi
mkdir -p "$DISPATCH_STATE_DIR"
# PermissionRequest fires as the approval prompt opens and names the tool, so Dispatch can show
# Approve / Reject at once; the permission_prompt notification only comes after ~6s idle.
if [ "$state" = "permission" ]; then
  printf '%s' "$input" > "$file_base.permission.json"
  printf 'needs_you %s permission\n' "$(date +%s)" > "$file_base.state"
  exit 0
fi
if [ "$state" != "needs_you" ]; then
  rm -f "$file_base.permission.json"
fi
# The idle reminder fires about a minute after Claude stops; the pane already shows done.
if [ "$state" = "needs_you" ] && printf '%s' "$input" | grep -q '"notification_type" *: *"idle_prompt"'; then
  exit 0
fi
# A permission prompt is recorded as the reason, so Dispatch can show Approve / Reject.
reason=""
if [ "$state" = "needs_you" ] && printf '%s' "$input" | grep -q '"notification_type" *: *"permission_prompt"'; then
  # Keep the time PermissionRequest wrote: keys typed in the prompt since then must still count.
  grep -q '^needs_you .* permission' "$file_base.state" 2>/dev/null && exit 0
  reason=" permission"
fi
printf '%s %s%s\n' "$state" "$(date +%s)" "$reason" > "$file_base.state"
