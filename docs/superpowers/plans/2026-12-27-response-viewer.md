# Conversation Viewer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-pane Conversation view that renders the live Claude transcript as turns, tool cards, file changes and a permission card, beside the unchanged terminal.

**Architecture:** Rust follows `<session>.jsonl` with `notify`, normalizes lines to a small `Event` enum and streams batches over a Tauri `Channel`. Pure TS turns them into `Turn`s and HTML strings; a thin DOM class swaps only changed turns.

**Tech Stack:** Tauri v2, Rust (`serde_json`, new `notify`), plain TypeScript + Vite, `marked` (new), Monaco `colorize` (existing), `node --test`, `cargo test`.

**Spec:** `docs/superpowers/specs/2026-12-27-response-viewer-design.md`

## Global Constraints

- No React; plain TS like the rest of `src/`. New deps only `notify` (Rust) and `marked` (npm).
- Never approve a tool call except by sending Claude's own TUI keys (Enter / Esc); never pass bypass flags.
- Model output must not run script: raw HTML escaped, links only `http:`, `https:`, `mailto:`.
- Thinking content is never sent to the page; only its duration.
- Terminal, hooks, resume, worktrees keep working unchanged.

## Review Focus

- A half-written last line when watching starts is completed later, not dropped → `LineBuffer` test (Task 2).
- A new session in the same pane (`/clear`) changes `transcript_path` → view clears and re-watches (Task 7, manual check).
- A multi-MB Bash output → preview capped at 60 lines / 8 KB (Task 1 test).
- `<script>`, `<img onerror>`, `javascript:` in model text render inert (Task 4 test).
- A tool call with no result when the turn is interrupted shows "interrupted", not "running" forever (Task 5 test).

---

### Task 1: Transcript normalizer (Rust)

**Files:** Create `src-tauri/src/transcript.rs`; modify `src-tauri/src/lib.rs` (`mod transcript;`).

**Interfaces — Produces:**
`#[serde(tag = "kind", rename_all = "snake_case")] enum Event` with variants (all carry `at: String`):
`Prompt{text}`, `Text{text}`, `Thinking{ms: u64}`, `ToolStart{id, name, summary}`, `ToolEnd{id, ok: bool, output}`,
`FileChange{tool_id, path, added: u32, removed: u32, lines: Vec<String>}`, `Interrupted`, `TurnEnd{reason}`.
`pub fn normalize(line: &str) -> Vec<Event>`.

- [ ] Tests (`#[cfg(test)]` in the file), using trimmed real lines:
  - `prompt_from_user_string` → `[Prompt{text:"fix it"}]`; `isMeta: true` → `[]`; `isSidechain: true` → `[]`.
  - `assistant_blocks_map_to_events`: text + thinking(`thinkingDurationMs` 4000 on the line) + tool_use Bash `{command:"ls -a"}` → `Text`, `Thinking{ms:4000}`, `ToolStart{name:"Bash", summary:"ls -a"}`; thinking text absent from serialized output.
  - `tool_result_error_and_cap`: `is_error:true` → `ok:false`; 100-line content → output has 60 lines and ≤ 8192 bytes.
  - `edit_result_gives_file_change`: `toolUseResult.structuredPatch` lines `["+a","+b","-c"," d"]` → `added:2, removed:1`.
  - `write_create_counts_lines`: `toolUseResult{type:"create", content:"a\nb\n"}` → `added:2`.
  - `interrupt_and_turn_end`: user text starting `[Request interrupted by user` → `Interrupted`; assistant `stop_reason:"end_turn"` adds `TurnEnd{reason:"end_turn"}` after its blocks.
  - `unknown_and_bad_lines_ignored`: `{"type":"api-request-blob"}` and `not json` → `[]`.
- [ ] Run `cargo test transcript` → fails (module missing).
- [ ] Implement. Summary per tool: Bash `command`; Read/Edit/Write/MultiEdit/NotebookEdit `file_path`; Grep/Glob `pattern`; Agent/Task `description`; WebFetch `url`; WebSearch `query`; else first string field. Summaries are one line, ≤ 200 chars. tool_result `content` may be a string or a list of `{type:"text",text}`.
- [ ] `cargo test` → all pass.

### Task 2: Line buffer, watcher, finder (Rust)

**Files:** Modify `src-tauri/src/transcript.rs`, `src-tauri/src/lib.rs`, `src-tauri/Cargo.toml` (`notify = "8"`).

**Interfaces — Produces (Tauri commands):**
`transcript_watch(key: String, path: String, on_events: Channel<serde_json::Value>)` — sends `{"reset":true}` first, then `{"events":[Event…]}` batches; `transcript_unwatch(key: String)`; `transcript_find(session_id: String) -> Option<String>`.
Struct `LineBuffer { fn push(&mut self, bytes: &[u8]) -> Vec<String> }`.

- [ ] Tests: `line_buffer_keeps_partial_tail` (`push(b"a\nb")` → `["a"]`, `push(b"c\n")` → `["bc"]`); `find_rejects_unsafe_ids` (`"../x"` → `None`).
- [ ] Run → fail. Implement: state `Mutex<HashMap<String, RecommendedWatcher>>` managed in `lib.rs`; a thread per watch reads from the saved offset on each notify event; file shorter than offset → send reset, offset 0. Session id must match `^[\w-]+$`.
- [ ] `cargo test` → pass.

### Task 3: Permission reason from the hook

**Files:** Modify `scripts/ccterm-hook.sh`, `src-tauri/src/files.rs` (`ClaudePane.reason: Option<String>`), `src/api.ts` (`ClaudePane.reason: string | null`; `ClaudeStatus.transcript_path?: string`).

- [ ] Hook writes `needs_you <ts> permission` when input has `"notification_type":"permission_prompt"`; `claude_panes` reads the third token. Verify: `printf '{"notification_type":"permission_prompt"}' | CCTERM_PANE=99 CCTERM_STATE_DIR=$SCRATCH scripts/ccterm-hook.sh needs_you; cat $SCRATCH/99.state` → `needs_you <digits> permission`.

### Task 4: Safe Markdown (TS)

**Files:** Create `src/markdown.ts`, `src/markdown.test.ts`; `npm install marked`.

**Interfaces — Produces:** `renderMarkdown(text: string): string`.

- [ ] Tests: headings/lists/tables render (`<table>` present); `<script>alert(1)</script>` → no `<script`; `<img src=x onerror=alert(1)>` → no `<img`; `[x](javascript:alert(1))` → no `href="javascript`; `[x](https://a.b)` → `data-url="https://a.b"` and no `href`; fenced ```ts block → `<pre data-lang="ts"><code>` with escaped text.
- [ ] Run `node --test src/markdown.test.ts` → fail; implement with a `marked` renderer override (`html`, `link`, `image`, `code`); → pass.

### Task 5: Turn model (TS)

**Files:** Create `src/conversation-model.ts`, `src/conversation-model.test.ts`.

**Interfaces — Produces:**
`type TranscriptEvent` (mirror of Rust `Event`), `interface ToolCall {id,name,summary,status:'running'|'ok'|'error'|'interrupted',output,startedAt,endedAt?,change?: FileChange}`,
`interface Turn {id: string; prompt: string; at: string; items: (TextItem|ThinkingItem|ToolCall)[]; status:'running'|'done'|'interrupted'}`,
`buildTurns(events: TranscriptEvent[]): Turn[]`, `durationLabel(startIso: string, endIso: string): string` (`"0.4s"`, `"12s"`, `"2m 5s"`).

- [ ] Tests: prompt starts a turn; tool_end pairs by id; `FileChange` attaches to its tool; `TurnEnd` → `done`; `Interrupted` → turn `interrupted` and running tools `interrupted`; events before any prompt go into a turn with `prompt: ""`; `durationLabel` values above.
- [ ] Run → fail; implement; → pass.

### Task 6: Conversation rendering + view (TS)

**Files:** Create `src/conversation.ts`, `src/conversation.test.ts`; modify `src/styles.css`.

**Interfaces — Produces:** `renderTurn(turn: Turn, open: Set<string>, query: string): string` (pure);
`class ConversationView { el; constructor(events: ConversationEvents); setEvents(e: TranscriptEvent[]): void; reset(): void; setPermission(pending: ToolCall | null): void; focusSearch(): void }`,
`interface ConversationEvents { onSubmit(text: string): void; onPermission(approve: boolean): void; onShowTerminal(): void; onOpenFile(path: string, line: number | null): void }`.

- [ ] Tests on `renderTurn`: tool card has name, summary, status class, duration; file change shows `+2 −1` and `data-open-path`; `open` Set controls the `open` attribute; thinking shows `Thinking · 4s`; done turns not in `open` render collapsed.
- [ ] Run → fail; implement; → pass. DOM class: keyed turn nodes, replace only on changed HTML; Monaco `colorize` for `pre[data-lang]` with a cache; toolbar (Terminal, search with count, expand/collapse all, auto-scroll, copy last response); prompt textarea (Enter send, Shift+Enter newline); permission card with Approve / Reject / Answer in terminal.

### Task 7: Pane integration

**Files:** Modify `src/pane.ts`, `src/main.ts`, `src/bar.ts`, `src/api.ts`, `index.html` (help rows).

- [ ] `TermPane`: `view: 'terminal' | 'conversation'`, `.pane-chat` host beside `.pane-term`, `toggleView()`; `submitPrompt` uses bracketed paste when `term.modes.bracketedPasteMode`.
- [ ] main: `⌘E` + bar button (`data-action="toggle-view"`) toggle; while open, watch `claude.status.transcript_path` (else `transcriptFind(sessionId)`); re-watch when the path changes; unwatch on close/terminal view. Permission card from `claude.state === 'needs_you' && reason === 'permission'` and the last running tool; Approve writes `\r`, Reject writes `\x1b`, both re-checked against current state. Prompt box: busy → `queuedPrompt`, else `submitPrompt`.
- [ ] Verify: `npx tsc --noEmit`, all `node --test src/*.test.ts`, `cargo test`, `npx vite build`; then manual run in `npm run tauri dev` per Review Focus.
