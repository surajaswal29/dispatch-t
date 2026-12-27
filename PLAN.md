# ccterm v1 plan

A light Tauri v2 terminal built around Claude Code.

## Stack
- Rust backend: `portable-pty` (one PTY per pane), git/gh via `std::process::Command`, file read/write, macOS notifications via `osascript`.
- Frontend: plain TypeScript + Vite, `@xterm/xterm` (+ fit, web-links), `monaco-editor` 0.58 (editor + diff).
- Tests: `cargo test` for Rust parsers, `node --test` (native TS) for pure TS helpers.

## How Claude info reaches a pane
1. Every PTY gets `CCTERM_PANE=<id>` and `CCTERM_STATE_DIR=~/.cache/ccterm/panes`.
2. `scripts/ccterm-statusline.sh` (Claude `statusLine` command) writes `<id>.status.json`, then hands the same JSON to the previous status line command so the display is unchanged.
3. `scripts/ccterm-hook.sh <state>` (Claude hooks) writes `<id>.state`:
   UserPromptSubmit/PostToolUse -> working, Notification -> needs_you, Stop -> done, SessionEnd -> removes files.
4. The frontend polls `claude_panes()` every second.

Shell folder tracking: zsh starts with `ZDOTDIR=shell/zsh`, which sources the user's own dotfiles and adds an OSC 7 (current folder) precmd hook.

## v1 features
1. Tabs; each tab holds panes side by side (Cmd+T tab, Cmd+D split, Cmd+W close).
2. Per-pane bottom bar: folder, branch, +/- diff, PR # with CI + review, model, effort, ctx %, cost, 5h/7d limits, cache warm countdown, Claude state.
3. Sidebar: Claude sessions across panes (state badge, click to focus), changed files, file tree.
4. Monaco viewer/editor (Cmd+S saves) and diff view vs HEAD for changed files; file paths in terminal output are clickable.
5. macOS notification when a pane goes to needs_you or done while not focused.
6. Config: `~/.config/ccterm/config.json` (fontFamily, fontSize).

## Speed and developer-experience pass (done)
- Output: PTY reads merged in 4 ms windows (max 256 KB) and sent as raw bytes, not JSON.
- Rendering: WebGL renderer with DOM fallback; Unicode 11 widths so emoji and Claude's symbols line up.
- Git: `--no-optional-locks` so polling never blocks Claude's git commands; only the visible tab is polled; polling pauses while the window is hidden.
- DOM: bars, sidebar and tabs only re-render when their content changed.
- Page reload kills old shells (`pty_reset`); restored layout falls back to ~ for deleted folders.
- Keys: Shift+Enter = new line in Claude, Cmd+F find, Cmd+K clear, Cmd+= / - / 0 font size, Cmd+/ help, Cmd+click links and paths.
- Safety: Cmd+W on a pane where Claude is working asks for a second press; unsaved editor asks too.
- Tabs and pane folders restore on launch; editor panel width is draggable and remembered.
- Dropped files paste as quoted paths; Dock badge counts panes that need you; window title follows the focused pane.
- File tree refreshes (keeping open folders) when the set of changed files changes.

## Library pass (done)
- File tree: Wunderbaum (keyboard nav, virtual rows, lazy folders) + Bootstrap Icons file-type icons; git colours on files and a dot on folders holding changes.
- Panes: Split.js draggable dividers (flex-basis mode); sidebar width draggable too.
- Quick open ⌘P over `git ls-files` with fzf ranking (15k files: ~180 ms list, ~30 ms search); ⌘Enter inserts `@path` for Claude. ⌘⇧P command list on the same picker.
- Native right-click menus (Tauri menu API) on files, changes and the terminal: open, diff, mention, copy path, reveal in Finder, find, clear, split, close.
- Notifications via tauri-plugin-notification instead of osascript; copy via `pbcopy` command.

## Left for later
OSC 133 command blocks, LSP, packaging a signed .app, arbitrary split trees.

## Wiring into Claude Code (no global change)
Inside ccterm shells only, `.zshrc` aliases `claude` to `claude --settings scripts/claude-settings.json`,
which adds the status line and hooks above. `~/.claude/settings.json` is untouched.
