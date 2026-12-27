# Conversation viewer — design

Date: 2026-12-27 · Status: approved approach (A, transcript viewer)

## Intent

Claude Code's terminal output is hard to scan. Dispatch should show each Claude session as a
structured conversation (turns, Markdown, tool cards, file changes, permission prompts) while
Claude Code keeps running in the pane's terminal exactly as today.

## Goals

- Per-pane **Conversation / Terminal** toggle over the *same live session*.
- Turns: prompt, assistant text (Markdown, highlighted code, copy), tool cards, file changes,
  permission card, completion state. Completed turns collapse.
- Controls: auto-scroll, search, expand/collapse all, copy response, prompt box.
- Works after a restart: a pane's last session can be read back from disk.

## Non-goals

- Replacing the terminal or Claude's TUI; slash-command menus stay in the terminal.
- Word-by-word streaming (the transcript is written a message at a time).
- Headless `claude -p --output-format stream-json` panes (approach B; possible later as its own pane type).

## Anti-goals (failure even if it "works")

- Any path that approves a tool call without Claude's own permission prompt, or passes bypass flags.
- Model output able to run script in the webview (the page can call `pty_write` / `write_text`).
- Showing thinking content. Only "Thinking · 4s" is shown.
- Breaking sessions, hooks, worktrees, resume, or the raw terminal.

## Approaches considered

- **A. Transcript viewer (picked).** Follow `~/.claude/projects/<dir>/<session>.jsonl`, which the
  interactive session already writes, and render it. Keeps the PTY model untouched; restore is free.
  Costs: message-level updates; undocumented format.
- **B. Headless engine.** Run `claude -p` with stream-json in and out. True streaming and a
  documented permission channel, but a separate process from the TUI, loses TUI features, and needs
  hook/state rework. Rejected for now: violates "don't break existing workflows".

## Facts this rests on (checked on this machine, Claude Code 2.1.311)

- Transcript lines are JSON objects; only `type: "user" | "assistant"` matter (16 types seen; the rest
  are internal). Assistant `message.content` blocks: `text`, `thinking`, `tool_use {id,name,input}`.
  User blocks: `tool_result {tool_use_id, content, is_error}`; the line's `toolUseResult` holds
  structured data (Edit: `filePath`, `structuredPatch[{oldStart,newStart,lines}]`; Write: `filePath`,
  `content`, `type: "create"|"update"`). Prompts are user lines with string content; `isMeta` lines are
  injected context (skip); `isSidechain` lines belong to subagents (skip; the Agent card shows them).
- The status-line JSON Dispatch already saves per pane carries `transcript_path` and `session_id`
  (likely; confirm live). Fallback: find `<session_id>.jsonl` under `~/.claude/projects/*/`.

## Design

### Rust (`src-tauri/src/transcript.rs`)

- `normalize(line) -> Vec<Event>`: pure, unit-tested. Unknown types and bad JSON yield nothing.
- `Event` (serde, tagged `kind`, every event has `at` timestamp string):
  `prompt {text}`, `text {text}`, `thinking {ms}`, `tool_start {id, name, summary}`,
  `tool_end {id, ok, output}` (output capped at 60 lines / 8 KB),
  `file_change {tool_id, path, added, removed, lines}` (hunk lines capped), `interrupted`,
  `turn_end {reason}` (assistant `stop_reason == "end_turn"`).
- `LineBuffer`: splits appended bytes into complete lines and keeps the unfinished tail (tested).
- `transcript_watch(key, path, on_events: Channel)`: reads from byte 0 (replay = restore), then
  follows the file with the `notify` crate (FSEvents; no polling) from the last offset. One watcher per
  key; a new call for the same key replaces it; `transcript_unwatch(key)` stops it. If the file is
  truncated, restart from 0 and tell the page to clear.
- `transcript_find(session_id) -> Option<String>` for restored panes.
- Channel (Tauri v2 streaming) instead of global `emit`, matching the PTY output path. *(builder's call)*

### Hook

`ccterm-hook.sh` records the notification type: `needs_you <ts> permission` for
`notification_type == "permission_prompt"`. `claude_panes` exposes it as `reason`.

### Frontend

- `src/conversation-model.ts` (pure, node-tested): `buildTurns(events) -> Turn[]`, tool summaries,
  durations from timestamps, turn status (running / done / interrupted / failed).
- `src/markdown.ts` (node-tested): `marked` with raw HTML escaped, links limited to http(s)/mailto
  and opened through the existing `[data-url]` handler, images rendered as links, code blocks as
  `<pre data-lang>` for Monaco `colorize` (already bundled; no new highlighter).
- `src/conversation.ts`: `ConversationView` per pane. Renders each turn to an HTML string (pure,
  testable) and replaces only turns whose content changed; `<details>` open state kept in a Set.
  Toolbar: Terminal toggle, search (hides non-matching turns, shows count), expand/collapse all,
  auto-scroll (off when the user scrolls up), copy last response. Prompt box: Enter sends via
  bracketed paste + Enter (queues through the existing prompt queue while Claude is busy),
  Shift+Enter new line.
- Permission card when the pane is `needs_you` with reason `permission`: shows the pending tool.
  **Approve** sends Enter (Claude's highlighted default, "Yes"), **Reject** sends Esc — the same keys
  a user presses in the TUI, so Claude's own permission check decides. "Answer in terminal" covers
  the other options. Buttons act only while the state is still `needs_you/permission`.
- Pane: `⌘E` and a bar button toggle the view. The watcher runs only while the view is open.
- Visuals: existing Tokyo Night tokens, 1px borders, compact cards, no gradients or motion beyond
  the existing working pulse.

## Risks

- Format drift: parser reads known fields only; fixture tests from real lines; unknown → ignored.
- Approve via Enter relies on "Yes" being the highlighted default (likely; verify live).
- Big transcripts (MBs): Rust caps previews; collapsed turns render header only.

## Left to the builder

Icons per tool, exact caps, CSS details, search highlighting style.
