#!/bin/bash
# Claude Code status line for Dispatch: saves the status JSON for this pane, then draws the usual line.
# Dispatch's --settings replaces the user's statusLine, so their own command is read back from
# ~/.claude/settings.json (plutil reads JSON and ships with macOS; jq may not be installed).
# shortcut: only the user settings file is read, not project .claude/settings.json; read those too if asked.
input=$(cat)
if [ -n "$DISPATCH_PANE" ] && [ -n "$DISPATCH_STATE_DIR" ]; then
  mkdir -p "$DISPATCH_STATE_DIR"
  tmp="$DISPATCH_STATE_DIR/$DISPATCH_PANE.status.json.tmp"
  printf '%s' "$input" > "$tmp" && mv "$tmp" "$DISPATCH_STATE_DIR/$DISPATCH_PANE.status.json"
fi
next=$(plutil -extract statusLine.command raw -o - "$HOME/.claude/settings.json" 2>/dev/null)
[ -n "$next" ] && printf '%s' "$input" | bash -c "$next"
exit 0
