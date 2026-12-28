#!/bin/bash
# Claude Code status line for Dispatch: saves the status JSON for this pane, then draws the usual line.
input=$(cat)
if [ -n "$DISPATCH_PANE" ] && [ -n "$DISPATCH_STATE_DIR" ]; then
  mkdir -p "$DISPATCH_STATE_DIR"
  tmp="$DISPATCH_STATE_DIR/$DISPATCH_PANE.status.json.tmp"
  printf '%s' "$input" > "$tmp" && mv "$tmp" "$DISPATCH_STATE_DIR/$DISPATCH_PANE.status.json"
fi
printf '%s' "$input" | bash "${DISPATCH_STATUSLINE_NEXT:-$HOME/.claude/moltamp-statusline.sh}"
