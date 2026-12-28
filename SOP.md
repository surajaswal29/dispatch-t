# Dispatch — Standard Operating Procedure

Dispatch is a lightweight macOS terminal built for working with Claude Code across several
git worktrees. It is a Tauri v2 app (Rust backend, TypeScript frontend, about 2,100 lines)
and lives in `~/dispatch-t`. It runs in dev mode only for now; there is no packaged `.app` yet.

## 1. What it does

| Area | What you get |
| --- | --- |
| Terminal | Tabs, side-by-side panes with draggable dividers, GPU rendering, find, clear, font zoom. Tabs and their folders reopen on the next launch. |
| Pane bar | Folder · branch · changed files `+added −removed` · PR number with CI (✓ ● ✗) and review state · Claude model and effort · context % · cost · 5h / 7d limits · prompt-cache countdown · Claude state. |
| Sidebar | **Claude sessions** across all tabs (working / needs you / done, click to jump), **Changes** in the focused pane's repo (click for a diff vs HEAD), **Files** tree with VS Code's Material icons, git colours, and refresh / collapse-all buttons. The button at the top left of the tab bar hides or shows the sidebar. |
| Theme | Tokyo Night across the terminal colours, the app and the editor (`src/theme.ts`, mirrored in `src/styles.css`). |
| Editor | Monaco (the VS Code editor) in a right panel: open, edit, `⌘S` save, side-by-side diff vs HEAD. |
| Finding things | `⌘P` quick open over every file in the repo (fuzzy), `⌘⇧P` command list. |
| Claude helpers | `⇧Enter` adds a new line in the Claude prompt, `⌘Enter` in quick open inserts `@path`, dropped files paste as quoted paths, right-click "Mention in Claude". |
| Alerts | macOS notification and Dock badge when a session needs you or finishes while you are looking elsewhere. `⌘W` asks twice before closing a pane where Claude is working. |
| Shell | In Dispatch only: `ls` shows a one-level tree (folders first, `.gitignore` applied), `lt` shows two levels. `ls -la` and other flags stay plain `ls`. |

## 2. One-time setup

Prerequisites (already done on this Mac): Node 26, Rust (`rustup`), Xcode command line tools,
`git`, `gh` (logged in, for PR info), `tree`.

```bash
cd ~/dispatch-t
npm install            # frontend packages
```

Rust crates download on the first run. Nothing in `~/.claude/settings.json` needs changing
(see section 5).

## 3. Daily use

### Start and stop

```bash
cd ~/dispatch-t && npm run tauri dev
```

- The first build takes a few minutes; later starts take seconds.
- Start it from a normal terminal (Warp, Terminal.app). Starting it from inside a Claude Code
  session works, because pane shells drop that session's variables, but a normal terminal is cleaner.
- Quit with `⌘Q`. Closing the dev command also closes the app.
- Code changes reload by themselves: frontend changes reload the page, Rust changes rebuild
  and restart the app. Open shells are closed on reload.

### Work with Claude

1. Open a tab (`⌘T`) and `cd` into a worktree. The bar shows branch, changes and PR within a few seconds.
2. Run `claude`. Inside Dispatch it runs with Dispatch's extra settings, so the bar and sidebar show
   its model, context %, cost, limits and state.
3. Split (`⌘D`) for another session, or open another tab for another worktree. Each repo keeps
   its own tab colour.
4. While Claude works, use the sidebar: watch states, click a changed file to review the diff,
   `⌘P` to open any file.
5. When a session needs you, you get a notification and the Dock badge counts it.
   Click the session in the sidebar to jump to it.

### Shortcuts (also shown with `⌘/`)

| Keys | Action |
| --- | --- |
| `⌘P` / `⌘⇧P` | Quick open file / all commands |
| `⌘T` / `⌘D` / `⌘W` | New tab / split pane / close editor or pane |
| `⌘1–9`, `⌘[` `⌘]` | Go to tab, previous / next pane |
| `⌘F` / `⌘K` | Find in terminal / clear terminal |
| `⌘=` `⌘-` `⌘0` | Font bigger / smaller / reset |
| `⌘B` | Toggle sidebar |
| `⇧Enter` | New line in the Claude prompt |
| `⌘`+click | Open a link in the browser, or a file path in the editor |
| `⌘S` | Save in the editor |
| Right-click | Menus on files, changes and the terminal |

## 4. Configuration

Optional file `~/.config/dispatch/config.json`. Every key is optional:

```json
{
  "fontFamily": "\"JetBrains Mono\", Menlo, monospace",
  "fontSize": 13,
  "lineHeight": 1.2,
  "scrollback": 10000,
  "optionIsMeta": true,
  "startDir": "/Users/mac/work-speechcake"
}
```

- `optionIsMeta: false` lets Option type characters like `#` or `€` instead of acting as Meta.
- Font size changed with `⌘=` / `⌘-`, the sidebar width, the editor width and the tab layout
  are remembered per machine and need no config.

## 5. How the Claude information gets in

No global Claude settings are changed. The chain is:

1. Every pane shell gets `DISPATCH_PANE=<id>`, `DISPATCH_STATE_DIR=~/.cache/dispatch/panes`
   and `DISPATCH_HOME=~/dispatch-t`, and loses any inherited Claude session variables.
2. zsh starts with Dispatch's dotfiles (`shell/zsh/`). They load your own `~/.zshenv`,
   `~/.zprofile` and `~/.zshrc` first, then add: folder reporting (OSC 7), the `ls` / `lt` tree,
   and `alias claude='claude --settings ~/dispatch-t/scripts/claude-settings.json'`.
3. That settings file adds, for sessions started in Dispatch only:
   - a **status line** (`scripts/dispatch-statusline.sh`) that saves Claude's status JSON to
     `<pane>.status.json`, then passes it on to your usual status line, so its look does not change;
   - **hooks** (`scripts/dispatch-hook.sh`) that write `<pane>.state`:
     SessionStart → idle, UserPromptSubmit and PostToolUse → working,
     Notification → needs you (the idle reminder is ignored), Stop → done, SessionEnd → files removed.
4. The app reads that folder every second, git every 4 seconds (visible tab only, without taking
   git locks), and `gh pr view` every 60 seconds or when the branch changes.

## 6. Development

| Task | Command (from `~/dispatch-t`) |
| --- | --- |
| Run | `npm run tauri dev` |
| Typecheck | `npx tsc --noEmit` |
| Frontend tests | `node --test src/format.test.ts` |
| Rust tests | `cd src-tauri && cargo test` |
| Frontend build | `npx vite build` |

### File map

| Path | Role |
| --- | --- |
| `src-tauri/src/pty.rs` | Shells: spawn, write, resize, kill, reset; batched raw output; env clean-up |
| `src-tauri/src/git.rs` | Branch, changes, PR via `gh`, HEAD file content, `git ls-files` |
| `src-tauri/src/files.rs` | Folder listing, read / write text, config, Claude state files, copy via `pbcopy` |
| `src-tauri/src/lib.rs` | App setup: menu, plugins, command list |
| `src/main.ts` | Wiring: polling, rendering, shortcuts, menus, notifications, startup |
| `src/workspace.ts` | Tabs, panes, Split.js dividers, layout save |
| `src/pane.ts` | One terminal: xterm and add-ons, links, search, `⇧Enter` |
| `src/bar.ts` · `src/sidebar.ts` | Pane bar and sidebar lists |
| `src/file-tree.ts` · `src/file-icons.ts` | Wunderbaum file tree with git colours; Material icon lookup |
| `src/theme.ts` | Tokyo Night colours for xterm and Monaco |
| `src/editor.ts` | Monaco editor and diff |
| `src/palette.ts` | `⌘P` / `⌘⇧P` picker (fzf) |
| `src/menus.ts` · `src/ui.ts` | Native menus; toast, storage, resizers |
| `src/format.ts` | Pure helpers (tested) |
| `shell/zsh/` | Dispatch's zsh startup files |
| `scripts/` | Claude status line, hook and settings |
| `PLAN.md` | Design notes and history |

Libraries in use: Tauri v2 (+ opener, notification plugins), portable-pty, xterm.js (fit,
web-links, webgl, unicode11, search), Monaco, Wunderbaum, Material Icon Theme, Bootstrap Icons
(buttons and tree arrows), Split.js, fzf.

### Checking the UI without the app window

The page can be loaded in a normal browser at `http://localhost:1420` while `tauri dev` runs,
with `window.__TAURI_INTERNALS__` replaced by a mock that answers `read_dir`, `pty_spawn` and the
other commands. Useful for layout checks; it does not test the real shell or Claude.

## 7. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `ls` shows plain columns | The shell started before the change, or `tree` is missing. Open a new tab (`⌘T`). |
| Bar shows no Claude info | Claude was started outside Dispatch, or as `command claude`. Start it with `claude` in a Dispatch pane. |
| No branch or PR | Folder is not a git repo, or `gh` is not logged in (`gh auth status`). PR info refreshes every 60 s. |
| `⌘P` says it needs a git repo | Quick open lists files with `git ls-files`; `cd` into a repo. |
| No notifications | Allow Dispatch in System Settings → Notifications. In dev mode the icon may be generic. |
| Round bubble next to the prompt | Probably the macOS input-source indicator (not confirmed). The macOS-wide switch: `defaults write kCFPreferencesAnyApplication TSMLanguageIndicatorEnabled 0`, then log out and in. |
| App will not start: port 1420 in use | Another `tauri dev` is running. Quit it first. |

## 8. Known limits

- Dev mode only. A packaged `.app` needs `shell/` and `scripts/` bundled as resources and a
  fuller `PATH` so `git`, `gh` and `tree` are found when launched from Finder.
- zsh only for the folder tracking, `ls` tree and `claude` alias.
- A file path that wraps onto two terminal rows is not clickable.
- The file tree may scroll back to the top when it refreshes after files change.
- Not built yet: Warp-style command blocks, go-to-definition in the editor, arbitrary split layouts.
