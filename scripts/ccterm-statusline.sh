#!/bin/bash
# Claude Code status line for ccterm: saves the status JSON for this pane, then draws the usual line.
input=$(cat)
if [ -n "$CCTERM_PANE" ] && [ -n "$CCTERM_STATE_DIR" ]; then
  mkdir -p "$CCTERM_STATE_DIR"
  tmp="$CCTERM_STATE_DIR/$CCTERM_PANE.status.json.tmp"
  printf '%s' "$input" > "$tmp" && mv "$tmp" "$CCTERM_STATE_DIR/$CCTERM_PANE.status.json"
fi
printf '%s' "$input" | bash "${CCTERM_STATUSLINE_NEXT:-$HOME/.claude/moltamp-statusline.sh}"
