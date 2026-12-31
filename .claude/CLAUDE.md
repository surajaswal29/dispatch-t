# Dispatch

A macOS Tauri app for running several Claude Code sessions side by side.

## Layout

- `src/`: frontend in plain TypeScript (xterm.js panes, Monaco editor, file tree). Tests sit next to the code as `*.test.ts`.
- `src-tauri/src/`: Rust backend. `pty.rs` spawns shells, `transcript.rs` reads Claude Code transcripts, `sessions.rs` lists and searches past sessions, `git.rs` and `files.rs` serve the sidebar.
- `scripts/` and `shell/zsh/`: **shipped inside the app** (listed in `bundle.resources` in `src-tauri/tauri.conf.json`), not dev scripts. They run on users' machines, so treat changes there as product code.
- `site/`: the landing page, deployed by `.github/workflows/pages.yml`.

## Commands

- `npm run tauri dev`: run the app.
- `npm run check`: typecheck, Biome lint/format check, frontend tests.
- `npm run format`: fix TS/JSON formatting.
- In `src-tauri/`: `cargo fmt`, `cargo clippy --all-targets -- -D warnings`, `cargo test`.

CI (`.github/workflows/ci.yml`) runs all of the above on every PR.

## Rules

- The version lives in `package.json` (Tauri reads it from there) and `src-tauri/Cargo.toml`. Bump both together.
- `cargo test` fails inside a Dispatch pane because the pane sets `DISPATCH_SHORT_PROMPT`; run it as `env -u DISPATCH_SHORT_PROMPT cargo test`.
